// SPDX-License-Identifier: AGPL-3.0-or-later

import {LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {jsonAssetBodyLimit, RequestBodyLimit} from '@app/api/middleware/RequestBodyLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {getPersonalNameplateService} from '@app/api/middleware/ServiceSingletons';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {
	PersonalNameplateListResponse,
	PersonalNameplateResponse,
	PersonalNameplateSlotParam,
	PersonalNameplateUploadRequest,
} from '@fluxer/schema/src/domains/cosmetics/CosmeticsSchemas';

/**
 * Personal name banner routes (personal banners spec 5.7). The replace and delete paths name the caller's slot, never
 * the banner id: a path is written to access logs next to the caller's address, and a banner id there would pair the
 * uploader with a banner every viewer sees (lesson b).
 */
export function PersonalNameplateController(app: HonoApp) {
	app.get(
		'/users/@me/nameplates',
		RateLimitMiddleware(RateLimitConfigs.PERSONAL_NAMEPLATE_LIST),
		LoginRequired,
		OpenAPI({
			operationId: 'list_my_personal_nameplates',
			summary: 'List my personal name banners',
			description:
				'Your own name banners, in slot order, with how many of your communities you wear each in, and your limits. Available when features.personal_nameplates is true in /.well-known/fluxer (and READY lists personal_nameplates). A limit of 0 means you may not upload one or show one, but you can still list and delete what you have.',
			responseSchema: PersonalNameplateListResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Users'],
		}),
		async (ctx) => {
			return ctx.json(await getPersonalNameplateService().list(ctx.get('user')));
		},
	);
	app.post(
		'/users/@me/nameplates',
		RequestBodyLimit(jsonAssetBodyLimit({nameplate: 1})),
		RateLimitMiddleware(RateLimitConfigs.PERSONAL_NAMEPLATE_UPLOAD),
		LoginRequired,
		Validator('json', PersonalNameplateUploadRequest),
		OpenAPI({
			operationId: 'create_my_personal_nameplate',
			summary: 'Upload a personal name banner',
			description:
				'Upload a name banner of your own into your lowest free slot (a slot emptied earlier keeps its banner ID). The image (PNG, JPEG, WebP, GIF or a still APNG, at least 320x64; an animated APNG is refused, animate with GIF or WebP) is stored as a 640x128 WebP. With every slot your max_personal_nameplates limit gives in use, answers MAX_PERSONAL_NAMEPLATES; while your free slot is still being deleted, 503 with Retry-After. A limit of 0 answers MISSING_PERMISSIONS.',
			requestSchema: PersonalNameplateUploadRequest,
			responseSchema: PersonalNameplateResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Users'],
		}),
		async (ctx) => {
			const {image} = ctx.req.valid('json');
			return ctx.json(await getPersonalNameplateService().upload(ctx.get('user'), image));
		},
	);
	app.put(
		'/users/@me/nameplates/:slot',
		RequestBodyLimit(jsonAssetBodyLimit({nameplate: 1})),
		RateLimitMiddleware(RateLimitConfigs.PERSONAL_NAMEPLATE_UPLOAD),
		LoginRequired,
		Validator('param', PersonalNameplateSlotParam),
		Validator('json', PersonalNameplateUploadRequest),
		OpenAPI({
			operationId: 'replace_my_personal_nameplate',
			summary: 'Replace a personal name banner',
			description:
				'Replace the picture of the banner in one of your slots. The banner keeps its ID, so every community where you wear it shows the new picture shortly after; its hash changes. An empty or unused slot answers UNKNOWN_NAMEPLATE. Counts with uploads toward the same rate limit.',
			requestSchema: PersonalNameplateUploadRequest,
			responseSchema: PersonalNameplateResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Users'],
		}),
		async (ctx) => {
			const {slot} = ctx.req.valid('param');
			const {image} = ctx.req.valid('json');
			return ctx.json(await getPersonalNameplateService().replace(ctx.get('user'), slot, image));
		},
	);
	app.delete(
		'/users/@me/nameplates/:slot',
		RateLimitMiddleware(RateLimitConfigs.PERSONAL_NAMEPLATE_DELETE),
		LoginRequired,
		Validator('param', PersonalNameplateSlotParam),
		OpenAPI({
			operationId: 'delete_my_personal_nameplate',
			summary: 'Delete a personal name banner',
			description:
				'Delete the banner in one of your slots. It leaves every new member payload at once and is taken off everywhere you wear it shortly after; the slot can then be used again. Always allowed, whatever your limits. An empty or unused slot answers UNKNOWN_NAMEPLATE.',
			responseSchema: null,
			statusCode: 204,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Users'],
		}),
		async (ctx) => {
			const {slot} = ctx.req.valid('param');
			await getPersonalNameplateService().delete(ctx.get('user').id, slot);
			return ctx.body(null, 204);
		},
	);
}
