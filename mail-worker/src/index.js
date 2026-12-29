import app from './hono/webs';
import { email } from './email/email';
import userService from './service/user-service';
import verifyRecordService from './service/verify-record-service';
import emailService from './service/email-service';
import kvObjService from './service/kv-obj-service';
import oauthService from "./service/oauth-service";
import analysisService from './service/analysis-service';
import attService from './service/att-service';
import jwtUtils from './utils/jwt-utils';
import KvConst from './const/kv-const';
import constant from './const/constant';

// SECURITY FIX (2026-12-29): /attachments/ and /static/ used to be served
// here, before the Hono app (and its JWT middleware) ever ran, so anyone
// who knew/guessed a key could download any user's attachment, and the key
// itself was sha256(content) — computable from known file contents.
// Rules now:
//  - /static/background/* stays public (login page background), key shape
//    is whitelisted, missing keys are 404 (not a Worker 500).
//  - /attachments/* requires a valid login session. <img>/<a> tags cannot
//    send an Authorization header, so the frontend appends the session JWT
//    as ?token= (same JWT the API already uses in the Authorization header,
//    and the same pattern the codebase already uses for Telegram links).
//    The attachment must belong to that user (sender/recipient copy) or to
//    the admin; missing / not-owned keys both return an empty 404, so there
//    is no 200-vs-500 existence oracle.

const ATT_KEY_RE = /^attachments\/[0-9a-f]{32}\.[A-Za-z0-9]{1,10}$/;
const BG_KEY_RE = /^static\/background\/[0-9a-f]{32}\.[A-Za-z0-9]{1,10}$/;

// Verify a login JWT the same way the security middleware does: signature
// + the token uuid must still be listed in the user's KV session record.
async function verifySession(env, token) {
	if (!token) {
		return null;
	}
	const result = await jwtUtils.verifyToken({ env }, token);
	if (!result) {
		return null;
	}
	const { userId, token: tokenUuid } = result;
	if (!userId || !tokenUuid) {
		return null;
	}
	const authInfo = await env.kv.get(KvConst.AUTH_INFO + userId, { type: 'json' });
	if (!authInfo || !authInfo.tokens || !authInfo.tokens.includes(tokenUuid)) {
		return null;
	}
	return authInfo.user;
}

export default {
	 async fetch(req, env, ctx) {

		const url = new URL(req.url)

		if (url.pathname.startsWith('/api/')) {
			url.pathname = url.pathname.replace('/api', '')
			req = new Request(url.toString(), req)
			return app.fetch(req, env, ctx);
		}

		if (url.pathname.startsWith('/static/')) {
			const key = url.pathname.substring(1);
			if (!BG_KEY_RE.test(key)) {
				return new Response(null, { status: 404 });
			}
			return await kvObjService.toObjResp({ env }, key);
		}

		if (url.pathname.startsWith('/attachments/')) {
			const key = url.pathname.substring(1);
			if (!ATT_KEY_RE.test(key)) {
				return new Response(null, { status: 404 });
			}

			const token = req.headers.get(constant.TOKEN_HEADER) || url.searchParams.get('token');
			const user = await verifySession(env, token);
			if (user) {
				const allowed = await attService.hasAccess({ env }, key, user.userId, user.email);
				if (!allowed) {
					return new Response(null, { status: 404 });
				}
			} else {
				// Telegram webapp flow: /telegram/getEmail/<jwt> embeds the
				// email HTML, whose inline images point here. That JWT
				// carries only an emailId; allow the attachment only if it
				// belongs to that exact email.
				const tg = token ? await jwtUtils.verifyToken({ env }, token) : null;
				const allowed = tg && tg.emailId
					? await attService.hasAccessByEmailId({ env }, key, tg.emailId)
					: false;
				if (!allowed) {
					return new Response(null, { status: 401 });
				}
			}

			try {
				return await kvObjService.toObjResp({ env }, key);
			} catch (e) {
				return new Response(null, { status: 404 });
			}
		}

		return env.assets.fetch(req);
	},
	email: email,
	async scheduled(c, env, ctx) {
		if (c.cron === '*/30 * * * *') {
			await analysisService.refreshEchartsCache({ env })
			return;
		}

		await verifyRecordService.clearRecord({ env })
		await userService.resetDaySendCount({ env })
		await emailService.completeReceiveAll({ env })
		await oauthService.clearNoBindOathUser({ env })
		await analysisService.refreshEchartsCache({ env })
	},
};
