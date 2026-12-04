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
	MAX_PERSONAL_NAMEPLATES,
	NAMEPLATE_FLAG_FLIPS,
	NAMEPLATE_FLAGS,
	NAMEPLATE_FLAGS_SUPPORTED,
	NAMEPLATE_HEIGHT,
	NAMEPLATE_MAX_DURATION_MS,
	NAMEPLATE_MAX_FRAMES,
	NAMEPLATE_MIN_SOURCE,
	NAMEPLATE_NAME_MAX,
	NAMEPLATE_NAME_MIN,
	NAMEPLATE_STORED_MAX_BYTES,
	NAMEPLATE_UPLOAD_MAX_SIZE,
	NAMEPLATE_WIDTH,
	PERSONAL_CRON_BATCH,
	PERSONAL_JOB_RETRY_MS,
	PERSONAL_NAMEPLATE_CACHE_MAX,
	PERSONAL_NAMEPLATE_CACHE_TTL_MS,
	PERSONAL_NAMEPLATE_RETIRE_GRACE_MS,
	PERSONAL_NAMEPLATE_SETTLE_MS,
	PERSONAL_NAMEPLATES_CEILING,
	PERSONAL_SCOPE,
} from '@fluxer/constants/src/CosmeticsConstants';
import {LIMIT_KEY_METADATA, LIMIT_KEY_SCOPES, LIMIT_KEYS} from '@fluxer/constants/src/LimitConfigMetadata';
import {UserTraits} from '@fluxer/constants/src/UserTraitConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {describe, expect, it} from 'vitest';

describe('cosmetics constants', () => {
	it('cosmetics_constants_match_spec', () => {
		expect(MAX_INSTANCE_NAMEPLATES).toBe(200);
		expect(MAX_INSTANCE_FONTS).toBe(24);
		expect(FONT_MAX_BYTES).toBe(1_048_576);
		expect(NAMEPLATE_STORED_MAX_BYTES).toBe(5_242_880);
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

describe('personal name banner constants', () => {
	it('personal_constants_match_spec', () => {
		expect(PERSONAL_SCOPE).toBe(1n);
		expect(PERSONAL_SCOPE).not.toBe(INSTANCE_SCOPE);
		expect(MAX_PERSONAL_NAMEPLATES).toBe(1);
		expect(PERSONAL_NAMEPLATES_CEILING).toBe(10);
		expect(PERSONAL_NAMEPLATE_CACHE_TTL_MS).toBe(10_000);
		expect(PERSONAL_NAMEPLATE_CACHE_MAX).toBe(4_096);
		expect(PERSONAL_NAMEPLATE_SETTLE_MS).toBe(15_000);
		expect(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS).toBe(120_000);
		expect(PERSONAL_JOB_RETRY_MS).toBe(900_000);
		expect(PERSONAL_CRON_BATCH).toBe(100);
		expect(NAMEPLATE_FLAG_FLIPS).toEqual({limit: 4, windowMs: 600_000});
	});

	// The settle pass must run after every process's resolve cache has expired, and the retired picture must
	// outlive the settle pass.
	it('personal_timings_are_ordered', () => {
		expect(PERSONAL_NAMEPLATE_SETTLE_MS).toBeGreaterThan(PERSONAL_NAMEPLATE_CACHE_TTL_MS);
		expect(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS).toBeGreaterThan(PERSONAL_NAMEPLATE_SETTLE_MS);
		expect(PERSONAL_JOB_RETRY_MS).toBeGreaterThan(PERSONAL_NAMEPLATE_RETIRE_GRACE_MS);
	});

	it('nameplate_flags_constants', () => {
		expect(NAMEPLATE_FLAGS).toEqual({
			HIDE_PERSONAL_NAMEPLATES: 1,
			HIDE_EXTERNAL_NAMEPLATES: 2,
			HIDE_FLAGS: 4,
			HIDE_OTHER_TAGS: 8,
			NO_WEAR_ELSEWHERE: 16,
		});
		// Bits 0, 2 and 3 (community tags), and bits 1 and 4 (#1541: other communities' banners hidden here; this
		// community's banners kept inside it).
		expect(NAMEPLATE_FLAGS_SUPPORTED).toBe(31);
	});

	it('no_personal_nameplates_trait_exists', () => {
		expect(UserTraits.NO_PERSONAL_NAMEPLATES).toBe('no_personal_nameplates');
	});
});

describe('cosmetics limit keys', () => {
	it('limit_keys_have_scope_and_metadata', () => {
		const expected = {
			max_guild_nameplates: {scope: 'guild', isToggle: false, unit: 'count'},
			nameplate_upload_max_size: {scope: 'both', isToggle: false, unit: 'bytes'},
			feature_member_cosmetics: {scope: 'user', isToggle: true},
			member_cosmetics_everywhere_per_minute: {scope: 'user', isToggle: false, unit: 'count'},
			member_cosmetics_saves_per_minute: {scope: 'user', isToggle: false, unit: 'count'},
			max_personal_nameplates: {scope: 'user', isToggle: false, unit: 'count'},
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

	it('limit_key_max_personal_nameplates_matches_spec', () => {
		expect(LIMIT_KEYS as ReadonlyArray<string>).toContain('max_personal_nameplates');
		expect(LIMIT_KEY_SCOPES.max_personal_nameplates).toBe('user');
		expect(LIMIT_KEY_METADATA.max_personal_nameplates).toEqual({
			key: 'max_personal_nameplates',
			label: 'Personal Name Banners',
			description: 'Name banners each user may upload for themselves (0 turns uploading and display off)',
			category: 'expressions',
			scope: 'user',
			isToggle: false,
			unit: 'count',
			min: 0,
			max: PERSONAL_NAMEPLATES_CEILING,
		});
		expect(LIMIT_KEY_METADATA.max_personal_nameplates.max).toBe(10);
	});

	it('nameplate_upload_max_size_is_both_scoped', () => {
		expect(LIMIT_KEY_SCOPES.nameplate_upload_max_size).toBe('both');
		expect(LIMIT_KEY_METADATA.nameplate_upload_max_size.scope).toBe('both');
	});

	it('limit_keys_are_unique', () => {
		expect(new Set(LIMIT_KEYS).size).toBe(LIMIT_KEYS.length);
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
		expect(policy.maxBytes).toBe(8 * 1024 * 1024);
		expect(policy.maxBytes).toBe(NAMEPLATE_UPLOAD_MAX_SIZE);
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
		expect(APIErrorCodes.MAX_PERSONAL_NAMEPLATES).toBe('MAX_PERSONAL_NAMEPLATES');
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
			'FONT_MISSING_POSTSCRIPT_NAME',
			'FONT_SANITIZER_REJECTED',
		]) {
			expect((ValidationErrorCodes as Record<string, string>)[code]).toBe(code);
		}
	});
});
