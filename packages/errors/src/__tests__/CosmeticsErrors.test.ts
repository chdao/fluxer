// SPDX-License-Identifier: AGPL-3.0-or-later

import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import {MaxGuildNameplatesError} from '@fluxer/errors/src/domains/cosmetics/MaxGuildNameplatesError';
import {MaxInstanceFontsError} from '@fluxer/errors/src/domains/cosmetics/MaxInstanceFontsError';
import {NameplateBlockedInGuildError} from '@fluxer/errors/src/domains/cosmetics/NameplateBlockedInGuildError';
import {UnknownCosmeticFontError} from '@fluxer/errors/src/domains/cosmetics/UnknownCosmeticFontError';
import {UnknownNameplateError} from '@fluxer/errors/src/domains/cosmetics/UnknownNameplateError';
import {getErrorMessageUnsafe} from '@fluxer/errors/src/i18n/ErrorI18n';
import {describe, expect, it} from 'vitest';

describe('cosmetics errors', () => {
	it('cosmetics_errors_have_spec_codes_and_statuses', () => {
		const cases = [
			[new UnknownNameplateError(), 'UNKNOWN_NAMEPLATE', 404],
			[new UnknownCosmeticFontError(), 'UNKNOWN_COSMETIC_FONT', 404],
			[new MaxGuildNameplatesError(20), 'MAX_GUILD_NAMEPLATES', 400],
			[new NameplateBlockedInGuildError(), 'NAMEPLATE_BLOCKED_IN_GUILD', 403],
			[new MaxInstanceFontsError(24), 'MAX_INSTANCE_FONTS', 400],
		] as const;
		for (const [error, code, status] of cases) {
			expect(error.code).toBe(code);
			expect(error.status).toBe(status);
			expect(error.message.length).toBeGreaterThan(0);
			expect(error.message).not.toContain('{');
		}
	});

	it('cosmetics_error_messages_never_name_a_guild', () => {
		expect(getErrorMessageUnsafe('MAX_GUILD_NAMEPLATES', 'en-US', {count: 20})).toContain('20 name banners');
		for (const code of ['UNKNOWN_NAMEPLATE', 'NAMEPLATE_BLOCKED_IN_GUILD']) {
			expect(getErrorMessageUnsafe(code, 'en-US', {})).not.toMatch(/\{|guild_id|\d{6,}/);
		}
	});

	it('font_reason_codes_have_messages', () => {
		const fontCodes = Object.values(ValidationErrorCodes).filter((code) => code.startsWith('FONT_'));
		expect(fontCodes).toHaveLength(13);
		for (const code of fontCodes) {
			const message = getErrorMessageUnsafe(code, 'en-US', {});
			expect(message, code).not.toBe(code);
			expect(message, code).not.toContain('{');
		}
	});
});
