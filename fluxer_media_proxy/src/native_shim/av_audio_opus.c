// SPDX-License-Identifier: AGPL-3.0-or-later

// Decode the first audio stream of an untrusted input and re-encode it as Ogg Opus at 48 kHz,
// mono when the source is mono and stereo otherwise, entirely in memory. Used for soundboard
// sounds, which clients upload as uncompressed WAV.

#include "native_shim_internal.h"

#include <libavutil/channel_layout.h>
#include <libavutil/samplefmt.h>

#define FLUXER_OPUS_SAMPLE_RATE 48000
#define FLUXER_OPUS_DEFAULT_FRAME_SIZE 960

typedef struct {
    fluxer_av_strip_input input;
    int stream_index;
    AVCodecContext *decoder;
    AVCodecContext *encoder;
    AVFilterGraph *graph;
    AVFilterContext *source;
    AVFilterContext *sink;
    AVFormatContext *output;
    AVStream *output_stream;
    AVPacket *packet;
    AVFrame *frame;
    AVFrame *filtered;
    int64_t next_pts;
    int64_t input_samples;
    int64_t max_samples;
    size_t max_output_size;
} fluxer_opus_job;

static void fluxer_opus_job_clear(fluxer_opus_job *job) {
    if (job->output != NULL) {
        if (job->output->pb != NULL) {
            uint8_t *discard = NULL;
            avio_close_dyn_buf(job->output->pb, &discard);
            av_free(discard);
            job->output->pb = NULL;
        }
        avformat_free_context(job->output);
        job->output = NULL;
    }
    avfilter_graph_free(&job->graph);
    avcodec_free_context(&job->encoder);
    avcodec_free_context(&job->decoder);
    av_packet_free(&job->packet);
    av_frame_free(&job->frame);
    av_frame_free(&job->filtered);
    fluxer_av_strip_input_close(&job->input);
}

static const AVCodec *fluxer_opus_find_encoder(int *out_experimental) {
    *out_experimental = 0;
    const AVCodec *encoder = avcodec_find_encoder_by_name("libopus");
    if (encoder != NULL) return encoder;
    // FFmpeg's native Opus encoder (CELT only, flagged experimental). Only reached on a build
    // without libopus; the media proxy image requires libopus (tools/install-native-deps.sh).
    encoder = avcodec_find_encoder(AV_CODEC_ID_OPUS);
    if (encoder != NULL) *out_experimental = 1;
    return encoder;
}

static enum AVSampleFormat fluxer_opus_sample_format(const AVCodec *encoder) {
    const void *formats = NULL;
    int count = 0;
    if (avcodec_get_supported_config(NULL, encoder, AV_CODEC_CONFIG_SAMPLE_FORMAT, 0,
                                     &formats, &count) < 0 ||
        formats == NULL || count <= 0) {
        return AV_SAMPLE_FMT_FLT;
    }
    const enum AVSampleFormat *list = formats;
    for (int i = 0; i < count; i++) {
        if (list[i] == AV_SAMPLE_FMT_FLT || list[i] == AV_SAMPLE_FMT_FLTP) return list[i];
    }
    return list[0];
}

static int fluxer_opus_open_decoder(fluxer_opus_job *job) {
    for (unsigned int i = 0; i < job->input.format->nb_streams; i++) {
        const AVStream *stream = job->input.format->streams[i];
        if (stream != NULL && stream->codecpar != NULL &&
            stream->codecpar->codec_type == AVMEDIA_TYPE_AUDIO) {
            job->stream_index = (int)i;
            break;
        }
    }
    if (job->stream_index < 0) return FLUXER_NATIVE_STATUS_UNSUPPORTED;
    const AVStream *stream = job->input.format->streams[job->stream_index];
    const AVCodec *decoder = avcodec_find_decoder(stream->codecpar->codec_id);
    if (!fluxer_av_audio_decoder_allowed(decoder)) return FLUXER_NATIVE_STATUS_UNSUPPORTED;
    job->decoder = avcodec_alloc_context3(decoder);
    if (job->decoder == NULL) return FLUXER_NATIVE_STATUS_ALLOCATION_FAILED;
    int rc = avcodec_parameters_to_context(job->decoder, stream->codecpar);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    job->decoder->pkt_timebase = stream->time_base;
    job->decoder->thread_count = 1;
    rc = avcodec_open2(job->decoder, decoder, NULL);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    if (job->decoder->sample_rate <= 0 || job->decoder->ch_layout.nb_channels <= 0) {
        return FLUXER_NATIVE_STATUS_CODEC_FAILURE;
    }
    if (job->decoder->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC) {
        int channels = job->decoder->ch_layout.nb_channels;
        av_channel_layout_uninit(&job->decoder->ch_layout);
        av_channel_layout_default(&job->decoder->ch_layout, channels);
    }
    return FLUXER_NATIVE_STATUS_OK;
}

static int fluxer_opus_open_encoder(fluxer_opus_job *job, int bitrate) {
    int experimental = 0;
    const AVCodec *encoder = fluxer_opus_find_encoder(&experimental);
    if (encoder == NULL) return FLUXER_NATIVE_STATUS_UNSUPPORTED;
    job->encoder = avcodec_alloc_context3(encoder);
    if (job->encoder == NULL) return FLUXER_NATIVE_STATUS_ALLOCATION_FAILED;
    int channels = job->decoder->ch_layout.nb_channels == 1 ? 1 : 2;
    av_channel_layout_default(&job->encoder->ch_layout, channels);
    job->encoder->sample_rate = FLUXER_OPUS_SAMPLE_RATE;
    job->encoder->sample_fmt = fluxer_opus_sample_format(encoder);
    job->encoder->bit_rate = bitrate;
    job->encoder->time_base = (AVRational){1, FLUXER_OPUS_SAMPLE_RATE};
    job->encoder->thread_count = 1;
    job->encoder->flags |= AV_CODEC_FLAG_BITEXACT | AV_CODEC_FLAG_GLOBAL_HEADER;
    if (experimental) job->encoder->strict_std_compliance = FF_COMPLIANCE_EXPERIMENTAL;
    int rc = avcodec_open2(job->encoder, encoder, NULL);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    return FLUXER_NATIVE_STATUS_OK;
}

static int fluxer_opus_open_filters(fluxer_opus_job *job) {
    job->graph = avfilter_graph_alloc();
    if (job->graph == NULL) return FLUXER_NATIVE_STATUS_ALLOCATION_FAILED;
    job->graph->nb_threads = 1;

    char layout[128];
    if (av_channel_layout_describe(&job->decoder->ch_layout, layout, sizeof(layout)) < 0) {
        return FLUXER_NATIVE_STATUS_CODEC_FAILURE;
    }
    const char *source_format = av_get_sample_fmt_name(job->decoder->sample_fmt);
    if (source_format == NULL) return FLUXER_NATIVE_STATUS_CODEC_FAILURE;
    char source_args[256];
    int written = snprintf(source_args, sizeof(source_args),
                           "time_base=1/%d:sample_rate=%d:sample_fmt=%s:channel_layout=%s",
                           job->decoder->sample_rate, job->decoder->sample_rate,
                           source_format, layout);
    if (written < 0 || (size_t)written >= sizeof(source_args)) {
        return FLUXER_NATIVE_STATUS_CODEC_FAILURE;
    }
    int rc = avfilter_graph_create_filter(&job->source, avfilter_get_by_name("abuffer"), "in",
                                          source_args, NULL, job->graph);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    rc = avfilter_graph_create_filter(&job->sink, avfilter_get_by_name("abuffersink"), "out",
                                      NULL, NULL, job->graph);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);

    const char *target_format = av_get_sample_fmt_name(job->encoder->sample_fmt);
    if (target_format == NULL) return FLUXER_NATIVE_STATUS_CODEC_FAILURE;
    char chain[256];
    written = snprintf(chain, sizeof(chain),
                       "aresample=%d,aformat=sample_fmts=%s:sample_rates=%d:channel_layouts=%s",
                       FLUXER_OPUS_SAMPLE_RATE, target_format, FLUXER_OPUS_SAMPLE_RATE,
                       job->encoder->ch_layout.nb_channels == 1 ? "mono" : "stereo");
    if (written < 0 || (size_t)written >= sizeof(chain)) {
        return FLUXER_NATIVE_STATUS_CODEC_FAILURE;
    }
    AVFilterInOut *outputs = avfilter_inout_alloc();
    AVFilterInOut *inputs = avfilter_inout_alloc();
    if (outputs == NULL || inputs == NULL) {
        avfilter_inout_free(&outputs);
        avfilter_inout_free(&inputs);
        return FLUXER_NATIVE_STATUS_ALLOCATION_FAILED;
    }
    outputs->name = av_strdup("in");
    outputs->filter_ctx = job->source;
    inputs->name = av_strdup("out");
    inputs->filter_ctx = job->sink;
    if (outputs->name == NULL || inputs->name == NULL) {
        avfilter_inout_free(&outputs);
        avfilter_inout_free(&inputs);
        return FLUXER_NATIVE_STATUS_ALLOCATION_FAILED;
    }
    rc = avfilter_graph_parse_ptr(job->graph, chain, &inputs, &outputs, NULL);
    avfilter_inout_free(&outputs);
    avfilter_inout_free(&inputs);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    rc = avfilter_graph_config(job->graph, NULL);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    int frame_size = job->encoder->frame_size > 0 ? job->encoder->frame_size
                                                  : FLUXER_OPUS_DEFAULT_FRAME_SIZE;
    av_buffersink_set_frame_size(job->sink, (unsigned int)frame_size);
    return FLUXER_NATIVE_STATUS_OK;
}

static int fluxer_opus_open_output(fluxer_opus_job *job) {
    int rc = avformat_alloc_output_context2(&job->output, NULL, "ogg", NULL);
    if (rc < 0 || job->output == NULL) return FLUXER_NATIVE_STATUS_ALLOCATION_FAILED;
    // Bit-exact: no random Ogg serial and no encoder version in OpusTags, so the same input
    // always produces the same bytes (and the same content hash).
    job->output->flags |= AVFMT_FLAG_BITEXACT;
    job->output_stream = avformat_new_stream(job->output, NULL);
    if (job->output_stream == NULL) return FLUXER_NATIVE_STATUS_ALLOCATION_FAILED;
    rc = avcodec_parameters_from_context(job->output_stream->codecpar, job->encoder);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    job->output_stream->time_base = job->encoder->time_base;
    rc = avio_open_dyn_buf(&job->output->pb);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    rc = avformat_write_header(job->output, NULL);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    return FLUXER_NATIVE_STATUS_OK;
}

static int fluxer_opus_check_limits(fluxer_opus_job *job) {
    int status = fluxer_native_deadline_status(job->input.deadline_monotonic_ms);
    if (status != FLUXER_NATIVE_STATUS_OK) return status;
    if (job->next_pts > job->max_samples) return FLUXER_NATIVE_STATUS_WORK_LIMIT_EXCEEDED;
    int64_t written = avio_tell(job->output->pb);
    if (written < 0) return FLUXER_NATIVE_STATUS_CODEC_FAILURE;
    if ((uint64_t)written > job->max_output_size) return FLUXER_NATIVE_STATUS_OUTPUT_LIMIT_EXCEEDED;
    return FLUXER_NATIVE_STATUS_OK;
}

// Send one encoder input (NULL flushes) and write every packet it produces.
static int fluxer_opus_encode(fluxer_opus_job *job, AVFrame *frame) {
    int rc = avcodec_send_frame(job->encoder, frame);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    for (;;) {
        rc = avcodec_receive_packet(job->encoder, job->packet);
        if (rc == AVERROR(EAGAIN) || rc == AVERROR_EOF) return FLUXER_NATIVE_STATUS_OK;
        if (rc < 0) return fluxer_native_status_from_av_error(rc);
        job->packet->stream_index = job->output_stream->index;
        av_packet_rescale_ts(job->packet, job->encoder->time_base, job->output_stream->time_base);
        rc = av_interleaved_write_frame(job->output, job->packet);
        av_packet_unref(job->packet);
        if (rc < 0) return fluxer_native_status_from_av_error(rc);
        int status = fluxer_opus_check_limits(job);
        if (status != FLUXER_NATIVE_STATUS_OK) return status;
    }
}

// Pull every frame the filter graph has ready and encode it.
static int fluxer_opus_drain_filters(fluxer_opus_job *job) {
    for (;;) {
        int rc = av_buffersink_get_frame(job->sink, job->filtered);
        if (rc == AVERROR(EAGAIN) || rc == AVERROR_EOF) return FLUXER_NATIVE_STATUS_OK;
        if (rc < 0) return fluxer_native_status_from_av_error(rc);
        job->filtered->pts = job->next_pts;
        job->next_pts += job->filtered->nb_samples;
        int status = fluxer_opus_check_limits(job);
        if (status == FLUXER_NATIVE_STATUS_OK) status = fluxer_opus_encode(job, job->filtered);
        av_frame_unref(job->filtered);
        if (status != FLUXER_NATIVE_STATUS_OK) return status;
    }
}

static int fluxer_opus_filter_decoded(fluxer_opus_job *job) {
    for (;;) {
        int rc = avcodec_receive_frame(job->decoder, job->frame);
        if (rc == AVERROR(EAGAIN) || rc == AVERROR_EOF) return FLUXER_NATIVE_STATUS_OK;
        if (rc < 0) return fluxer_native_status_from_av_error(rc);
        // Formats whose layout changes mid-stream are not worth supporting for short clips.
        if (job->frame->sample_rate != job->decoder->sample_rate ||
            job->frame->format != job->decoder->sample_fmt ||
            av_channel_layout_compare(&job->frame->ch_layout, &job->decoder->ch_layout) != 0) {
            if (job->frame->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC &&
                job->frame->ch_layout.nb_channels == job->decoder->ch_layout.nb_channels &&
                job->frame->sample_rate == job->decoder->sample_rate &&
                job->frame->format == job->decoder->sample_fmt) {
                av_channel_layout_uninit(&job->frame->ch_layout);
                rc = av_channel_layout_copy(&job->frame->ch_layout, &job->decoder->ch_layout);
                if (rc < 0) {
                    av_frame_unref(job->frame);
                    return fluxer_native_status_from_av_error(rc);
                }
            } else {
                av_frame_unref(job->frame);
                return FLUXER_NATIVE_STATUS_UNSUPPORTED;
            }
        }
        // Timestamps are rebuilt from the sample count: the abuffer time base is 1/sample_rate
        // and containers with gaps or bogus pts must not make the resampler pad or drop audio.
        job->frame->pts = job->input_samples;
        job->input_samples += job->frame->nb_samples;
        rc = av_buffersrc_add_frame_flags(job->source, job->frame, 0);
        av_frame_unref(job->frame);
        if (rc < 0) return fluxer_native_status_from_av_error(rc);
        int status = fluxer_opus_drain_filters(job);
        if (status != FLUXER_NATIVE_STATUS_OK) return status;
    }
}

static int fluxer_opus_run(fluxer_opus_job *job) {
    for (;;) {
        int status = fluxer_opus_check_limits(job);
        if (status != FLUXER_NATIVE_STATUS_OK) return status;
        int rc = av_read_frame(job->input.format, job->packet);
        if (rc == AVERROR_EOF) break;
        if (rc < 0) {
            return fluxer_native_status_from_av_error_with_deadline(
                rc, job->input.deadline_monotonic_ms);
        }
        if (job->packet->stream_index != job->stream_index) {
            av_packet_unref(job->packet);
            continue;
        }
        rc = avcodec_send_packet(job->decoder, job->packet);
        av_packet_unref(job->packet);
        // A single corrupt packet is skipped, as players do; a stream that decodes to
        // nothing at all is rejected below.
        if (rc < 0 && rc != AVERROR_INVALIDDATA && rc != AVERROR(EAGAIN)) {
            return fluxer_native_status_from_av_error(rc);
        }
        status = fluxer_opus_filter_decoded(job);
        if (status != FLUXER_NATIVE_STATUS_OK) return status;
    }
    int rc = avcodec_send_packet(job->decoder, NULL);
    if (rc < 0 && rc != AVERROR_EOF) return fluxer_native_status_from_av_error(rc);
    int status = fluxer_opus_filter_decoded(job);
    if (status != FLUXER_NATIVE_STATUS_OK) return status;
    rc = av_buffersrc_add_frame_flags(job->source, NULL, 0);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    status = fluxer_opus_drain_filters(job);
    if (status != FLUXER_NATIVE_STATUS_OK) return status;
    if (job->next_pts == 0) return FLUXER_NATIVE_STATUS_CODEC_FAILURE;
    status = fluxer_opus_encode(job, NULL);
    if (status != FLUXER_NATIVE_STATUS_OK) return status;
    rc = av_write_trailer(job->output);
    if (rc < 0) return fluxer_native_status_from_av_error(rc);
    return fluxer_opus_check_limits(job);
}

int fluxer_av_transcode_audio_to_opus(
    const void *media_data,
    size_t media_len,
    int stereo_bitrate,
    int mono_bitrate,
    double max_duration_seconds,
    size_t max_output_size,
    long long deadline_monotonic_ms,
    struct fluxer_av_opus_out *out
) {
    if (out == NULL) return FLUXER_NATIVE_STATUS_CODEC_FAILURE;
    memset(out, 0, sizeof(*out));
    if (stereo_bitrate < 6000 || stereo_bitrate > 510000 || mono_bitrate < 6000 ||
        mono_bitrate > 510000 || !(max_duration_seconds > 0.0) ||
        max_duration_seconds > 3600.0 || max_output_size == 0) {
        return FLUXER_NATIVE_STATUS_CODEC_FAILURE;
    }
    fluxer_opus_job job;
    memset(&job, 0, sizeof(job));
    job.stream_index = -1;
    job.max_samples = (int64_t)(max_duration_seconds * FLUXER_OPUS_SAMPLE_RATE);
    job.max_output_size = max_output_size;
    int status = fluxer_av_strip_input_open(&job.input, media_data, media_len,
                                            FLUXER_AV_INPUT_FORMATS, deadline_monotonic_ms);
    if (status == FLUXER_NATIVE_STATUS_OK) status = fluxer_opus_open_decoder(&job);
    if (status == FLUXER_NATIVE_STATUS_OK) {
        int mono = job.decoder->ch_layout.nb_channels == 1;
        status = fluxer_opus_open_encoder(&job, mono ? mono_bitrate : stereo_bitrate);
    }
    if (status == FLUXER_NATIVE_STATUS_OK) status = fluxer_opus_open_filters(&job);
    if (status == FLUXER_NATIVE_STATUS_OK) status = fluxer_opus_open_output(&job);
    if (status == FLUXER_NATIVE_STATUS_OK) {
        job.packet = av_packet_alloc();
        job.frame = av_frame_alloc();
        job.filtered = av_frame_alloc();
        if (job.packet == NULL || job.frame == NULL || job.filtered == NULL) {
            status = FLUXER_NATIVE_STATUS_ALLOCATION_FAILED;
        }
    }
    if (status == FLUXER_NATIVE_STATUS_OK) status = fluxer_opus_run(&job);
    if (status == FLUXER_NATIVE_STATUS_OK) {
        uint8_t *buffer = NULL;
        int size = avio_close_dyn_buf(job.output->pb, &buffer);
        job.output->pb = NULL;
        if (size <= 0 || buffer == NULL) {
            av_free(buffer);
            status = FLUXER_NATIVE_STATUS_CODEC_FAILURE;
        } else if ((size_t)size > max_output_size) {
            av_free(buffer);
            status = FLUXER_NATIVE_STATUS_OUTPUT_LIMIT_EXCEEDED;
        } else {
            out->data = buffer;
            out->size = (size_t)size;
            out->channels = job.encoder->ch_layout.nb_channels;
            out->duration_seconds = (double)job.next_pts / FLUXER_OPUS_SAMPLE_RATE;
        }
    }
    fluxer_opus_job_clear(&job);
    return status;
}
