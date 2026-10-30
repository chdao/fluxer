#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later

# Regenerates the bundled default soundboard sounds from pure synthesis (no samples).
# Output is deterministic for a given ffmpeg build; durations feed SOUNDBOARD_DEFAULT_SOUNDS.

set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out_dir="$script_dir/../src/media/sounds/soundboard"
ffmpeg_bin="${FFMPEG_BIN:-ffmpeg}"
sample_rate=48000
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

mkdir -p "$out_dir"

render() {
	local name="$1"
	local graph="$2"
	"$ffmpeg_bin" -hide_banner -loglevel error -y -filter_complex "$graph" -map '[out]' \
		-ac 1 -ar "$sample_rate" -c:a pcm_s16le "$tmp_dir/$name.wav"
}

# Two-pass linear loudnorm so every clip lands at the same perceived loudness without pumping.
encode() {
	local name="$1"
	local wav="$tmp_dir/$name.wav"
	local stats
	stats="$("$ffmpeg_bin" -hide_banner -nostats -i "$wav" \
		-af 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json' -f null - 2>&1 | sed -n '/^{/,/^}/p')"
	local measured_i measured_tp measured_lra measured_thresh offset
	measured_i="$(sed -n 's/.*"input_i" : "\(.*\)".*/\1/p' <<<"$stats")"
	measured_tp="$(sed -n 's/.*"input_tp" : "\(.*\)".*/\1/p' <<<"$stats")"
	measured_lra="$(sed -n 's/.*"input_lra" : "\(.*\)".*/\1/p' <<<"$stats")"
	measured_thresh="$(sed -n 's/.*"input_thresh" : "\(.*\)".*/\1/p' <<<"$stats")"
	offset="$(sed -n 's/.*"target_offset" : "\(.*\)".*/\1/p' <<<"$stats")"
	"$ffmpeg_bin" -hide_banner -loglevel error -y -i "$wav" \
		-af "loudnorm=I=-16:TP=-1.5:LRA=11:linear=true:measured_I=$measured_i:measured_TP=$measured_tp:measured_LRA=$measured_lra:measured_thresh=$measured_thresh:offset=$offset,aresample=$sample_rate,afade=t=in:d=0.003,areverse,afade=t=in:d=0.01,areverse" \
		-ac 1 -ar "$sample_rate" -c:a libmp3lame -b:a 96k -map_metadata -1 -fflags +bitexact -flags:a +bitexact \
		-id3v2_version 0 "$out_dir/$name.mp3"
}

# Nasal sawtooth with a fast downward pitch bend, twice, pushed through a ~1 kHz formant.
render quack "aevalsrc=exprs='if(lt(t,0.76),(2*mod(560*mod(t,0.38)-450*mod(t,0.38)*mod(t,0.38),1)-1)*min(mod(t,0.38)/0.008,1)*exp(-5*mod(t,0.38))*lt(mod(t,0.38),0.28),0)':s=$sample_rate:d=0.8,highpass=f=300,equalizer=f=1050:t=q:w=2:g=12,equalizer=f=2400:t=q:w=3:g=5,lowpass=f=3800[out]"

# Detuned saw stack around 455 Hz, saturated, in a short-short-long rhythm.
render airhorn "aevalsrc=exprs='tanh(2.2*((2*mod(455*t,1)-1)+(2*mod(458.5*t,1)-1)+0.6*(2*mod(911*t,1)-1)+0.4*(2*mod(1370*t,1)-1))/3)*(clip((t-0.0)/0.01,0,1)*clip((0.2-t)/0.02,0,1)+clip((t-0.28)/0.01,0,1)*clip((0.48-t)/0.02,0,1)+clip((t-0.56)/0.01,0,1)*clip((1.7-t)/0.08,0,1))':s=$sample_rate:d=1.75,highpass=f=180,equalizer=f=1800:t=q:w=1.5:g=4,lowpass=f=6000[out]"

# 4.5 kHz carrier amplitude-modulated into triple-pulse trills every half second.
render cricket "aevalsrc=exprs='(sin(2*PI*4500*t)+0.25*sin(2*PI*9000*t))*pow(0.5-0.5*cos(2*PI*32*mod(t,0.55)),2)*lt(mod(t,0.55),0.0937)*(0.85+0.15*sin(2*PI*0.7*t))':s=$sample_rate:d=2.1,highpass=f=2500[out]"

# Sparse, slightly irregular filtered-noise claps with a hint of room.
render golf-clap "anoisesrc=color=white:seed=7:sample_rate=$sample_rate:duration=2.4:amplitude=1[noise];aevalsrc=exprs='gte(t,0.02)*exp(-(t-0.02)*38)+0.9*gte(t,0.47)*exp(-(t-0.47)*42)+gte(t,0.86)*exp(-(t-0.86)*36)+0.85*gte(t,1.31)*exp(-(t-1.31)*40)+0.95*gte(t,1.69)*exp(-(t-1.69)*38)':s=$sample_rate:d=2.4[env];[noise][env]amultiply,bandpass=f=1400:t=q:w=0.9,highpass=f=500,aecho=0.8:0.5:23|41:0.25|0.15[out]"

# Muted trombone wah-wah: G4, F#4, F4 then a long wobbling E4; brightness swells per note.
render sad-horn "aevalsrc=exprs='between(t,0,0.42)*clip(t/0.03,0,1)*clip((0.42-t)/0.05,0,1)*(sin(PI*t/0.42)*(2*mod(392*t,1)-1)+(1-sin(PI*t/0.42))*sin(2*PI*392*t))+between(t,0.48,0.9)*clip((t-0.48)/0.03,0,1)*clip((0.9-t)/0.05,0,1)*(sin(PI*(t-0.48)/0.42)*(2*mod(370*(t-0.48),1)-1)+(1-sin(PI*(t-0.48)/0.42))*sin(2*PI*370*(t-0.48)))+between(t,0.96,1.38)*clip((t-0.96)/0.03,0,1)*clip((1.38-t)/0.05,0,1)*(sin(PI*(t-0.96)/0.42)*(2*mod(349.2*(t-0.96),1)-1)+(1-sin(PI*(t-0.96)/0.42))*sin(2*PI*349.2*(t-0.96)))+between(t,1.46,2.8)*clip((t-1.46)/0.04,0,1)*clip((2.8-t)/0.35,0,1)*((0.5+0.5*sin(2*PI*2.6*(t-1.46)-PI/2))*(2*mod(329.6*(t-1.46)-0.4*cos(2*PI*5.5*(t-1.46)),1)-1)+(0.5-0.5*sin(2*PI*2.6*(t-1.46)-PI/2))*sin(2*PI*(329.6*(t-1.46)-0.4*cos(2*PI*5.5*(t-1.46)))))':s=$sample_rate:d=2.85,highpass=f=120,equalizer=f=1100:t=q:w=1.2:g=6,lowpass=f=3200[out]"

# Two pitch-dropping drum hits with snare noise, then a long high-passed cymbal wash.
render ba-dum-tss "aevalsrc=exprs='gte(t,0)*exp(-t*14)*sin(2*PI*(150*t+3.5*(1-exp(-20*t))))+0.35*gte(t,0)*exp(-t*30)*(2*random(0)-1)+gte(t,0.2)*exp(-(t-0.2)*12)*sin(2*PI*(95*(t-0.2)+3*(1-exp(-20*(t-0.2)))))+0.25*gte(t,0.2)*exp(-(t-0.2)*35)*(2*random(1)-1)':s=$sample_rate:d=1.8[drums];anoisesrc=color=white:seed=42:sample_rate=$sample_rate:duration=1.8:amplitude=1,highpass=f=5500,highpass=f=5500,equalizer=f=9000:t=q:w=1:g=4[cymnoise];aevalsrc=exprs='0.8*gte(t,0.5)*clip((t-0.5)/0.004,0,1)*exp(-(t-0.5)*3.2)':s=$sample_rate:d=1.8[cymenv];[cymnoise][cymenv]amultiply[cymbal];[drums][cymbal]amix=inputs=2:normalize=0[out]"

# Bell: inharmonic partials with independent exponential decays.
render ding "aevalsrc=exprs='clip(t/0.002,0,1)*(sin(2*PI*1046*t)*exp(-t*2.6)+0.55*sin(2*PI*2883*t)*exp(-t*4.5)+0.3*sin(2*PI*5652*t)*exp(-t*7)+0.15*sin(2*PI*9344*t)*exp(-t*11)+0.4*sin(2*PI*523*t)*exp(-t*3.5))':s=$sample_rate:d=1.6[out]"

# Spring: a sine whose pitch wobbles fast and settles, with a twangy second harmonic.
render boing "aevalsrc=exprs='clip(t/0.004,0,1)*exp(-t*2.8)*(sin(2*PI*(200*t+90*t*t-(130/(2*PI*11))*cos(2*PI*11*t)*exp(-2.5*t)))+0.35*sin(4*PI*(200*t+90*t*t-(130/(2*PI*11))*cos(2*PI*11*t)*exp(-2.5*t))))':s=$sample_rate:d=1.05[out]"

for name in quack airhorn cricket golf-clap sad-horn ba-dum-tss ding boing; do
	encode "$name"
done
