// SPDX-License-Identifier: AGPL-3.0-or-later

// Local, read-only voice status feed for companion apps (stream decks, overlays).
// Opt-in from the app's desktop settings (persisted as `status_api` in the
// desktop settings.json); a token is generated into the same block on first
// start and every client must present it as `?token=`. The loopback server only
// listens while the API is enabled: WebSocket at /status (push), plain GET at
// /status for one-shot reads. Connections from web origins are
// always refused, so a website can never read who the user is in voice with.

import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type {Duplex} from 'node:stream';
import {BUILD_CHANNEL, type BuildChannel} from '@electron/common/BuildChannel';
import {
	getOrCreateStatusApiToken,
	isStatusApiEnabled,
	regenerateStatusApiToken,
	setStatusApiEnabled,
} from '@electron/common/DesktopConfig';
import type {VoiceStatusApiSettings, VoiceStatusPayload} from '@electron/common/Types';
import {app, BrowserWindow} from 'electron';
import log from 'electron-log';

export const STATUS_API_PATH = '/status';
const STATUS_API_PORTS: Record<BuildChannel, number> = {
	stable: 21863,
	canary: 21864,
	development: 21865,
};
const STATUS_API_PORT = STATUS_API_PORTS[BUILD_CHANNEL];
const STATUS_API_PROTOCOL_VERSION = 1;
const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_CLIENTS = 16;
const MAX_INBOUND_BUFFER_BYTES = 64 * 1024;
const MAX_OUTBOUND_BUFFER_BYTES = 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

interface StatusClient {
	socket: Duplex;
	inbound: Buffer;
	lastSeenAt: number;
}

const clients = new Set<StatusClient>();
let latestVoiceStatus: VoiceStatusPayload | null = null;
let latestVoiceStatusJson = 'null';
let heartbeatTimer: NodeJS.Timeout | null = null;
let server: http.Server | null = null;
let serverListening = false;

function isAllowedClientOrigin(origin: string | undefined): boolean {
	if (!origin || origin === 'null') return true;
	let parsed: URL;
	try {
		parsed = new URL(origin);
	} catch {
		return false;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
	return LOOPBACK_HOSTNAMES.has(parsed.hostname);
}

function tokensMatch(presented: string | null, expected: string): boolean {
	if (!presented) return false;
	const presentedBuffer = Buffer.from(presented);
	const expectedBuffer = Buffer.from(expected);
	if (presentedBuffer.length !== expectedBuffer.length) return false;
	return crypto.timingSafeEqual(presentedBuffer, expectedBuffer);
}

function authorize(req: http.IncomingMessage): 'ok' | 'disabled' | 'forbidden' {
	if (!isStatusApiEnabled()) return 'disabled';
	if (!isAllowedClientOrigin(req.headers.origin)) return 'forbidden';
	const url = new URL(req.url ?? '/', 'http://127.0.0.1');
	if (!tokensMatch(url.searchParams.get('token'), getOrCreateStatusApiToken())) return 'forbidden';
	return 'ok';
}

function isStatusApiRequest(req: http.IncomingMessage): boolean {
	const url = new URL(req.url ?? '/', 'http://127.0.0.1');
	return url.pathname === STATUS_API_PATH;
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
	const length = payload.length;
	let header: Buffer;
	if (length < 126) {
		header = Buffer.from([0x80 | opcode, length]);
	} else if (length <= 0xffff) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | opcode;
		header[1] = 126;
		header.writeUInt16BE(length, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(length), 2);
	}
	return Buffer.concat([header, payload]);
}

function sendFrame(client: StatusClient, opcode: number, payload: Buffer): void {
	if (client.socket.destroyed) return;
	// A client that stops reading would otherwise buffer every speaking update
	// in memory; it gets dropped and is expected to reconnect.
	if (client.socket.writableLength > MAX_OUTBOUND_BUFFER_BYTES) {
		dropClient(client);
		return;
	}
	client.socket.write(encodeFrame(opcode, payload));
}

function sendJson(client: StatusClient, message: unknown): void {
	sendFrame(client, OPCODE_TEXT, Buffer.from(JSON.stringify(message)));
}

function runHeartbeat(): void {
	const now = Date.now();
	for (const client of clients) {
		if (now - client.lastSeenAt > HEARTBEAT_TIMEOUT_MS) {
			dropClient(client);
			continue;
		}
		sendFrame(client, OPCODE_PING, Buffer.alloc(0));
	}
	if (clients.size === 0) stopHeartbeat();
}

function ensureHeartbeat(): void {
	if (heartbeatTimer) return;
	heartbeatTimer = setInterval(runHeartbeat, HEARTBEAT_INTERVAL_MS);
	heartbeatTimer.unref();
}

function stopHeartbeat(): void {
	if (!heartbeatTimer) return;
	clearInterval(heartbeatTimer);
	heartbeatTimer = null;
}

function buildHelloMessage() {
	return {
		type: 'hello',
		version: STATUS_API_PROTOCOL_VERSION,
		app: {version: app.getVersion(), channel: BUILD_CHANNEL, platform: process.platform},
	};
}

function buildVoiceStatusMessage() {
	return {type: 'voice_status', data: latestVoiceStatus};
}

function dropClient(client: StatusClient): void {
	clients.delete(client);
	if (!client.socket.destroyed) client.socket.destroy();
}

function closeClient(client: StatusClient, payload: Buffer = Buffer.alloc(0)): void {
	if (!client.socket.destroyed) {
		client.socket.end(encodeFrame(OPCODE_CLOSE, payload.subarray(0, 2)));
	}
	clients.delete(client);
}

function handleClientMessage(client: StatusClient, text: string): void {
	let message: unknown;
	try {
		message = JSON.parse(text);
	} catch {
		return;
	}
	if (!message || typeof message !== 'object') return;
	const op = (message as {op?: unknown}).op;
	if (op === 'get_voice_status') {
		sendJson(client, buildVoiceStatusMessage());
	}
}

// Parses client frames. Clients only ever need to send small control frames or
// short JSON requests, so fragmented messages are not reassembled.
function consumeInbound(client: StatusClient): void {
	while (client.inbound.length >= 2) {
		const buffer = client.inbound;
		const fin = (buffer[0] & 0x80) !== 0;
		const opcode = buffer[0] & 0x0f;
		const masked = (buffer[1] & 0x80) !== 0;
		let length = buffer[1] & 0x7f;
		let offset = 2;
		if (!masked) {
			dropClient(client);
			return;
		}
		if (length === 126) {
			if (buffer.length < offset + 2) return;
			length = buffer.readUInt16BE(offset);
			offset += 2;
		} else if (length === 127) {
			if (buffer.length < offset + 8) return;
			const bigLength = buffer.readBigUInt64BE(offset);
			if (bigLength > BigInt(MAX_INBOUND_BUFFER_BYTES)) {
				dropClient(client);
				return;
			}
			length = Number(bigLength);
			offset += 8;
		}
		if (buffer.length < offset + 4 + length) return;
		const mask = buffer.subarray(offset, offset + 4);
		offset += 4;
		const payload = Buffer.from(buffer.subarray(offset, offset + length));
		for (let i = 0; i < payload.length; i++) {
			payload[i] ^= mask[i % 4];
		}
		client.inbound = buffer.subarray(offset + length);
		switch (opcode) {
			case OPCODE_CLOSE:
				closeClient(client, payload);
				return;
			case OPCODE_PING:
				sendFrame(client, OPCODE_PONG, payload);
				break;
			case OPCODE_TEXT:
				if (fin) handleClientMessage(client, payload.toString('utf-8'));
				break;
			default:
				break;
		}
	}
}

function rejectUpgrade(socket: Duplex, status: string): void {
	socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function handleStatusApiUpgrade(req: http.IncomingMessage, socket: Duplex): void {
	const authorization = authorize(req);
	if (authorization !== 'ok') {
		rejectUpgrade(socket, authorization === 'disabled' ? '404 Not Found' : '403 Forbidden');
		return;
	}
	const key = req.headers['sec-websocket-key'];
	if (
		typeof key !== 'string' ||
		req.headers.upgrade?.toLowerCase() !== 'websocket' ||
		req.headers['sec-websocket-version'] !== '13'
	) {
		rejectUpgrade(socket, '400 Bad Request');
		return;
	}
	if (clients.size >= MAX_CLIENTS) {
		rejectUpgrade(socket, '503 Service Unavailable');
		return;
	}
	const accept = crypto
		.createHash('sha1')
		.update(key + WEBSOCKET_GUID)
		.digest('base64');
	socket.write(
		'HTTP/1.1 101 Switching Protocols\r\n' +
			'Upgrade: websocket\r\n' +
			'Connection: Upgrade\r\n' +
			`Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
	);
	const client: StatusClient = {socket, inbound: Buffer.alloc(0), lastSeenAt: Date.now()};
	clients.add(client);
	ensureHeartbeat();
	if (socket instanceof net.Socket) socket.setNoDelay(true);
	socket.on('data', (chunk: Buffer) => {
		client.lastSeenAt = Date.now();
		client.inbound = Buffer.concat([client.inbound, chunk]);
		if (client.inbound.length > MAX_INBOUND_BUFFER_BYTES) {
			dropClient(client);
			return;
		}
		consumeInbound(client);
	});
	socket.on('close', () => clients.delete(client));
	socket.on('error', () => dropClient(client));
	sendJson(client, buildHelloMessage());
	sendJson(client, buildVoiceStatusMessage());
}

function handleStatusApiHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
	const authorization = authorize(req);
	if (authorization !== 'ok') {
		res.writeHead(authorization === 'disabled' ? 404 : 403);
		res.end();
		return;
	}
	if (req.method !== 'GET') {
		res.writeHead(405, {Allow: 'GET'});
		res.end();
		return;
	}
	res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
	res.end(JSON.stringify({...buildHelloMessage(), voice_status: latestVoiceStatus}));
}

// `null` means the app has not reported yet (starting up, reloading, crashed).
export function updateVoiceStatus(status: VoiceStatusPayload | null): void {
	const json = JSON.stringify(status);
	if (json === latestVoiceStatusJson) return;
	latestVoiceStatus = status;
	latestVoiceStatusJson = json;
	for (const client of clients) {
		sendJson(client, buildVoiceStatusMessage());
	}
}

function broadcastStatusApiSettings(): void {
	const settings = getStatusApiSettings();
	for (const window of BrowserWindow.getAllWindows()) {
		if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
		window.webContents.send('voice-status-api-settings-changed', settings);
	}
}

function isLoopbackRequest(req: http.IncomingMessage): boolean {
	const remoteAddress = req.socket.remoteAddress;
	return remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1';
}

function handleServerRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
	if (!isLoopbackRequest(req)) {
		res.writeHead(403);
		res.end();
		return;
	}
	if (!isStatusApiRequest(req)) {
		res.writeHead(404);
		res.end();
		return;
	}
	handleStatusApiHttpRequest(req, res);
}

function handleServerUpgrade(req: http.IncomingMessage, socket: Duplex): void {
	if (!isLoopbackRequest(req) || !isStatusApiRequest(req)) {
		socket.destroy();
		return;
	}
	handleStatusApiUpgrade(req, socket);
}

function startServer(): Promise<void> {
	if (server) return Promise.resolve();
	const nextServer = http.createServer(handleServerRequest);
	nextServer.on('upgrade', handleServerUpgrade);
	server = nextServer;
	return new Promise((resolve) => {
		nextServer.once('error', (error: NodeJS.ErrnoException) => {
			log.warn(`[StatusApi] Could not listen on 127.0.0.1:${STATUS_API_PORT}: ${error.code ?? error.message}`);
			if (server === nextServer) server = null;
			serverListening = false;
			broadcastStatusApiSettings();
			resolve();
		});
		nextServer.listen(STATUS_API_PORT, '127.0.0.1', () => {
			serverListening = true;
			log.info(`[StatusApi] Voice status available at ws://127.0.0.1:${STATUS_API_PORT}${STATUS_API_PATH}`);
			broadcastStatusApiSettings();
			resolve();
		});
	});
}

function stopServer(): Promise<void> {
	closeStatusApiClients();
	const currentServer = server;
	server = null;
	serverListening = false;
	if (!currentServer) return Promise.resolve();
	return new Promise((resolve) => currentServer.close(() => resolve()));
}

export function startStatusApi(): Promise<void> {
	if (!isStatusApiEnabled()) return Promise.resolve();
	getOrCreateStatusApiToken();
	return startServer();
}

export function stopStatusApi(): Promise<void> {
	return stopServer();
}

export function getStatusApiSettings(): VoiceStatusApiSettings {
	const enabled = isStatusApiEnabled();
	return {
		enabled,
		token: enabled ? getOrCreateStatusApiToken() : null,
		port: STATUS_API_PORT,
		available: serverListening,
	};
}

export async function setStatusApiEnabledAndApply(enabled: boolean): Promise<VoiceStatusApiSettings> {
	setStatusApiEnabled(enabled);
	if (enabled) {
		getOrCreateStatusApiToken();
		await startServer();
	} else {
		await stopServer();
		updateVoiceStatus(null);
	}
	broadcastStatusApiSettings();
	return getStatusApiSettings();
}

// Clients authenticated with the old token are disconnected so the rotation
// takes effect immediately rather than on their next reconnect.
export function regenerateStatusApiTokenAndApply(): VoiceStatusApiSettings {
	regenerateStatusApiToken();
	closeStatusApiClients();
	broadcastStatusApiSettings();
	return getStatusApiSettings();
}

export function closeStatusApiClients(): void {
	for (const client of clients) {
		closeClient(client);
	}
	clients.clear();
	stopHeartbeat();
}
