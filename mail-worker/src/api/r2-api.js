import r2Service from '../service/r2-service';
import app from '../hono/hono';
import BizError from '../error/biz-error';
import attService from '../service/att-service';
import { t } from '../i18n/i18n';

// SECURITY FIX (2026-12-29): this route used to serve ANY key from the
// object store / KV namespace without authentication, leaking auth-uid:*
// (password hash + salt + session tokens) and setting: (Resend API key).
// Rules now:
//  - Only two key shapes are servable: attachments/<32 hex>.<ext> and
//    static/background/<32 hex>.<ext>. Anything else (auth-uid:, setting:,
//    public_key:, ../, ...) is a 404, so the key-existence oracle is gone.
//  - static/background/* stays public (login page background).
//  - attachments/* requires a logged-in user (security middleware runs for
//    every /oss/* path except /oss/static/background/) and the attachment
//    must belong to that user (sender or recipient copy) or to the admin.
//    Missing / not-owned keys return the same 404 as a nonexistent key.
//  - A missing object is a 404, never a 500 (no "Worker threw exception").

const ATT_KEY_RE = /^attachments\/[0-9a-f]{32}\.[A-Za-z0-9]{1,10}$/;
const BG_KEY_RE = /^static\/background\/[0-9a-f]{32}\.[A-Za-z0-9]{1,10}$/;

app.get('/oss/*', async (c) => {
	const key = c.req.path.split('/oss/')[1];

	if (!key || (!ATT_KEY_RE.test(key) && !BG_KEY_RE.test(key))) {
		throw new BizError('not found', 404);
	}

	if (BG_KEY_RE.test(key)) {
		return await serveObj(c, key);
	}

	// attachments/* : authenticated + ownership-checked
	const user = c.get('user');
	if (!user) {
		throw new BizError(t('authExpired'), 401);
	}

	const allowed = await attService.hasAccess(c, key, user.userId, user.email);
	if (!allowed) {
		throw new BizError('not found', 404);
	}

	return await serveObj(c, key);
});

async function serveObj(c, key) {
	let obj;
	try {
		obj = await r2Service.getObj(c, key);
	} catch (e) {
		// e.g. S3 GetObject on a missing key throws; treat as not found
		throw new BizError('not found', 404);
	}

	if (!obj) {
		throw new BizError('not found', 404);
	}

	// KV/R2/S3 getObj already returns a Response; r2-api used to rebuild it
	// from obj.body, which throws on a null object. Return it directly.
	if (obj instanceof Response) {
		return obj;
	}

	return new Response(obj.body, {
		headers: {
			'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
			'Content-Disposition': obj.httpMetadata?.contentDisposition || null
		}
	});
}
