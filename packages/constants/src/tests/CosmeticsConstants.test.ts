// SPDX-License-Identifier: AGPL-3.0-or-later

import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {formatAssetUploadExtensions, getPolicy, isExtensionAllowed} from '@fluxer/constants/src/AssetFormatPolicy';
import {AuditLogActionType} from '@fluxer/constants/src/AuditLogActionType';
import {
	FONT_MAX_BYTES,
	INSTANCE_SCOPE,
	MAX_INSTANCE_FONTS,
	MAX_INSTANCE_NAMEPLATES,
	MAX_NAMEPLATE_BLOCKLIST,
	NAMEPLATE_HEIGHT,
	NAMEPLATE_MAX_DURATION_MS,
	NAMEPLATE_MAX_FRAMES,
	NAMEPLATE_MIN_SOURCE,
	NAMEPLATE_NAME_MAX,
	NAMEPLATE_NAME_MIN,
	NAMEPLATE_STORED_MAX_BYTES,
	NAMEPLATE_WIDTH,
} from '@fluxer/constants/src/CosmeticsConstants';
import {LIMIT_KEY_METADATA, LIMIT_KEY_SCOPES, LIMIT_KEYS} from '@fluxer/constants/src/LimitConfigMetadata';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {describe, expect, it} from 'vitest';

describe('cosmetics constants', () => {
	it('cosmetics_constants_match_spec', () => {
		expect(MAX_INSTANCE_NAMEPLATES).toBe(200);
		expect(MAX_INSTANCE_FONTS).toBe(24);
		expect(FONT_MAX_BYTES).toBe(1_048_576);
		expect(NAMEPLATE_STORED_MAX_BYTES).toBe(1_572_864);
		expect(MAX_NAMEPLATE_BLOCKLIST).toBe(200);
		expect(NAMEPLATE_NAME_MIN).toBe(2);
		expect(NAMEPLATE_NAME_MAX).toBe(32);
		expect(NAMEPLATE_WIDTH).toBe(640);
		expect(NAMEPLATE_HEIGHT).toBe(128);
		expect(NAMEPLATE_MIN_SOURCE).toEqual({width: 320, height: 64});
		expect(NAMEPLATE_MAX_FRAMES).toBe(150);
		expect(NAMEPLATE_MAX_DURATION_MS).toBe(8000);
		expect(INSTANCE_SCOPE).toBe(0n);
	});
});

describe('cosmetics limit keys', () => {
	it('limit_keys_have_scope_and_metadata', () => {
		const expected = {
			max_guild_nameplates: {scope: 'guild', isToggle: false, unit: 'count'},
			nameplate_upload_max_size: {scope: 'guild', isToggle: false, unit: 'bytes'},
			feature_member_cosmetics: {scope: 'user', isToggle: true},
			member_cosmetics_everywhere_per_minute: {scope: 'user', isToggle: false, unit: 'count'},
			member_cosmetics_saves_per_minute: {scope: 'user', isToggle: false, unit: 'count'},
		} as const;
		for (const [key, shape] of Object.entries(expected)) {
			expect(LIMIT_KEYS as ReadonlyArray<string>).toContain(key);
			const typedKey = key as keyof typeof LIMIT_KEY_SCOPES;
			expect(LIMIT_KEY_SCOPES[typedKey]).toBe(shape.scope);
			const metadata = LIMIT_KEY_METADATA[typedKey];
			expect(metadata.key).toBe(key);
			expect(metadata.scope).toBe(shape.scope);
			expect(metadata.isToggle).toBe(shape.isToggle);
			expect(metadata.label.length).toBeGreaterThan(0);
			expect(metadata.description.length).toBeGreaterThan(0);
			if ('unit' in shape) {
				expect(metadata.unit).toBe(shape.unit);
			}
		}
	});
});

describe('cosmetics audit log actions', () => {
	it('audit_numbers_are_133_to_135_and_unique', () => {
		expect(AuditLogActionType.NAMEPLATE_CREATE).toBe(133);
		expect(AuditLogActionType.NAMEPLATE_UPDATE).toBe(134);
		expect(AuditLogActionType.NAMEPLATE_DELETE).toBe(135);
		const numeric = Object.entries(AuditLogActionType).filter(
			(entry): entry is [string, number] => typeof entry[1] === 'number',
		);
		for (const value of [133, 134, 135]) {
			expect(numeric.filter(([, v]) => v === value).map(([name]) => name)).toHaveLength(1);
		}
		const values = numeric.map(([, v]) => v);
		expect(new Set(values).size).toBe(values.length);
	});
});

describe('nameplate asset kind', () => {
	it('nameplate_kind_accepts_png_jpeg_webp_gif_apng', () => {
		const policy = getPolicy('nameplate');
		expect([...policy.upload]).toEqual(['png', 'jpeg', 'webp', 'gif', 'apng']);
		expect(policy.animated).not.toBe('never');
		expect(policy.maxBytes).toBe(4 * 1024 * 1024);
		for (const ext of ['png', 'jpeg', 'jpg', 'webp', 'gif', 'apng']) {
			expect(isExtensionAllowed('nameplate', ext)).toBe(true);
		}
	});

	// A still APNG is accepted, an animated one refused: messages do not offer APNG to animate a banner.
	it('nameplate_messages_do_not_advertise_apng', () => {
		expect(formatAssetUploadExtensions('nameplate', {labelStyle: 'extension'})).toBe('png, jpeg, webp, gif');
		expect(formatAssetUploadExtensions('nameplate')).toBe('PNG, JPEG, WebP, GIF');
		expect(formatAssetUploadExtensions('sticker', {labelStyle: 'extension'})).toContain('apng');
	});

	it('nameplate_kind_refuses_avif_heic_jxl_svg', () => {
		for (const ext of ['avif', 'heic', 'heif', 'jxl', 'svg']) {
			expect(isExtensionAllowed('nameplate', ext)).toBe(false);
		}
	});
});

describe('cosmetics admin ACLs', () => {
	it('cosmetics_acls_exist', () => {
		expect(AdminACLs.COSMETICS_LIST).toBe('cosmetics:list');
		expect(AdminACLs.COSMETICS_CREATE).toBe('cosmetics:create');
		expect(AdminACLs.COSMETICS_UPDATE).toBe('cosmetics:update');
		expect(AdminACLs.COSMETICS_DELETE).toBe('cosmetics:delete');
		expect(AdminACLs.ASSET_PURGE).toBe('asset:purge');
	});
});

describe('cosmetics error codes', () => {
	it('cosmetics_error_codes_exist', () => {
		expect(APIErrorCodes.UNKNOWN_NAMEPLATE).toBe('UNKNOWN_NAMEPLATE');
		expect(APIErrorCodes.UNKNOWN_COSMETIC_FONT).toBe('UNKNOWN_COSMETIC_FONT');
		expect(APIErrorCodes.MAX_GUILD_NAMEPLATES).toBe('MAX_GUILD_NAMEPLATES');
		expect(APIErrorCodes.NAMEPLATE_BLOCKED_IN_GUILD).toBe('NAMEPLATE_BLOCKED_IN_GUILD');
		expect(APIErrorCodes.MAX_INSTANCE_FONTS).toBe('MAX_INSTANCE_FONTS');
	});

	it('font_reason_codes_exist', () => {
		for (const code of [
			'FONT_BAD_MAGIC',
			'FONT_TOO_LARGE',
			'FONT_TABLE_COUNT',
			'FONT_TABLE_BOUNDS',
			'FONT_TABLE_OVERLAP',
			'FONT_MISSING_TABLE',
			'FONT_FORBIDDEN_TABLE',
			'FONT_TOO_MANY_GLYPHS',
			'FONT_BAD_FAMILY',
			'FONT_RESERVED_FAMILY',
			'FONT_DUPLICATE_FAMILY',
			'FONT_EMBEDDING_RESTRICTED',
			'FONT_LICENCE_REQUIRED',
		]) {
			expect((ValidationErrorCodes as Record<string, string>)[code]).toBe(code);
		}
	});
});
