import orm from '../entity/orm';
import { att } from '../entity/att';
import { and, eq, isNull, inArray, desc } from 'drizzle-orm';
import r2Service from './r2-service';
import constant from '../const/constant';
import fileUtils from '../utils/file-utils';
import { attConst } from '../const/entity-const';
import { parseHTML } from 'linkedom';
import { v4 as uuidv4 } from 'uuid';
import domainUtils from '../utils/domain-uitls';
import settingService from "./setting-service";

const attService = {

	// SECURITY FIX (2026-12-29): ownership check for attachment downloads.
	// An attachment may be downloaded only by a user who owns a copy of it
	// (sender or recipient row in the attachments table) or by the admin.
	// Returns false for unknown keys too, so callers can answer 404 for
	// "not found" and "not yours" alike (no existence oracle).
	async hasAccess(c, key, userId, userEmail) {
		if (userEmail && c.env.admin && userEmail === c.env.admin) {
			return true;
		}
		const rows = await orm(c).select().from(att).where(
			and(
				eq(att.key, key),
				eq(att.userId, userId)
			)
		).limit(1).all();
		return rows.length > 0;
	},

	// Variant for Telegram webapp links: the Telegram getEmail JWT carries
	// an emailId (not a user session). Allow the attachment only if it
	// belongs to that exact email.
	async hasAccessByEmailId(c, key, emailId) {
		const rows = await orm(c).select().from(att).where(
			and(
				eq(att.key, key),
				eq(att.emailId, emailId)
			)
		).limit(1).all();
		return rows.length > 0;
	},

	// SECURITY FIX (2026-12-29): write an object only if the key does not
	// exist yet. Attachment keys used to be content hashes shared by all
	// users, so re-uploading the same bytes overwrote another user's
	// Content-Disposition metadata. New keys are random UUIDs (see
	// saveSendAtt / email.js), and this guard protects legacy shared keys.
	async putAttIfAbsent(c, key, content, metadata) {
		let exists = false;
		try {
			exists = !!(await r2Service.getObj(c, key));
		} catch (e) {
			exists = false;
		}
		if (exists) {
			return;
		}
		await r2Service.putObj(c, key, content, metadata);
	},

	async addAtt(c, attachments) {

		for (let attachment of attachments) {

			let metadate = {
				contentType: attachment.mimeType,
			}

			// SECURITY FIX: strip CR/LF, path separators and control chars
			// from filenames so they cannot inject response headers or
			// break downloads (see finding #5: CRLF filename -> 500).
			const safeName = sanitizeFilename(attachment.filename);

			if (!attachment.contentId) {
				metadate.contentDisposition = `attachment;filename=${safeName}`
			} else {
				metadate.contentDisposition = `inline;filename=${safeName}`
				metadate.cacheControl = `max-age=259200`
			}

			await this.putAttIfAbsent(c, attachment.key, attachment.content, metadate);

		}

		await orm(c).insert(att).values(attachments).run();
	},

	list(c, params, userId) {
		const { emailId } = params;

		return orm(c).select().from(att).where(
			and(
				eq(att.emailId, emailId),
				eq(att.userId, userId),
				eq(att.type, attConst.type.ATT),
				isNull(att.contentId)
			)
		).all();
	},

	async toImageUrlHtml(c, content) {

		const { r2Domain } = await settingService.query(c);

		const { document } = parseHTML(content);

		const images = Array.from(document.querySelectorAll('img'));

		let imageDataList = [];

		for (const img of images) {

			//邮件正文base64图片转cid附件
			const src = img.getAttribute('src');
			if (src && src.startsWith('data:image')) {
				const file = fileUtils.base64ToFile(src);
				const buff = await file.arrayBuffer();
				const cid = uuidv4().replace(/-/g, '');
				// SECURITY FIX: random key instead of sha256(content) so the
				// key is not predictable from the file contents.
				const key = constant.ATTACHMENT_PREFIX + uuidv4().replace(/-/g, '') + fileUtils.getExtFileName(file.name);

				img.setAttribute('src', 'cid:' + cid);

				const attData = {};
				attData.key = key;
				attData.filename = file.name;
				attData.mimeType = file.type;
				attData.size = file.size;
				attData.buff = buff;
				attData.content = fileUtils.base64ToDataStr(src);
				attData.contentId = cid;

				imageDataList.push(attData);
			}

			//邮件正文站内图片转cid附件
			if (src && (src.startsWith(domainUtils.toOssDomain(r2Domain)) || src.startsWith('attachments/'))) {

				const cid = uuidv4().replace(/-/g, '')
				img.setAttribute('src', 'cid:' + cid);

				const attData = {};

				if (src.startsWith(domainUtils.toOssDomain(r2Domain))) {
					attData.key = src.replace(domainUtils.toOssDomain(r2Domain) + '/','');
				}

				if (src.startsWith('attachments/')) {
					attData.key = src;
				}

				attData.contentId = cid;
				attData.type = attConst.type.EMBED;
				imageDataList.push(attData);

			}

			const hasInlineWidth = img.hasAttribute('width');
			const style = img.getAttribute('style') || '';
			const hasStyleWidth = /(^|\s)width\s*:\s*[^;]+/.test(style);

			if (!hasInlineWidth && !hasStyleWidth) {
				const newStyle = (style ? style.trim().replace(/;$/, '') + '; ' : '') + 'max-width: 100%;';
				img.setAttribute('style', newStyle);
			}
		}

		//查询已有内嵌url图片信息
		const keys = [...new Set(imageDataList.filter(item => !item.content).map(item => item.key))];
		const dbImageList  = await this.selectOneByKeys(c, keys);

		//设置给当前附件
		await Promise.all(imageDataList.map(async image => {
			if (image.content) {
				return;
			}

			const dbImage = dbImageList.find(dbImage => image.key === dbImage.key);
			if (!dbImage) {
				return;
			}

			image.size = dbImage.size;
			image.filename = dbImage.filename;
			image.mimeType = dbImage.mimeType;
			image.contentType = dbImage.mimeType;

			const obj = await r2Service.getObj(c, image.key);
			if (!obj) {
				return;
			}

			image.content = obj instanceof ArrayBuffer ? obj : await obj.arrayBuffer();
		}))

		imageDataList = imageDataList.filter(image => image.content);

		return { imageDataList, html: document.toString() };
	},

	async saveSendAtt(c, attList, userId, accountId, emailId) {

		const attDataList = [];

		for (let att of attList) {
			att.buff = fileUtils.base64ToUint8Array(att.content);
			// SECURITY FIX: random UUID key instead of sha256(content), so
			// an attachment URL cannot be computed from known file contents
			// and two users' identical files no longer share one object.
			att.key = constant.ATTACHMENT_PREFIX + uuidv4().replace(/-/g, '') + fileUtils.getExtFileName(att.filename);
			const attData = { userId, accountId, emailId };
			attData.key = att.key;
			attData.size = att.buff.length;
			attData.filename = sanitizeFilename(att.filename);
			attData.mimeType = att.type;
			attData.type = attConst.type.ATT;
			attDataList.push(attData);
		}

		await orm(c).insert(att).values(attDataList).run();

		for (let att of attList) {
			await this.putAttIfAbsent(c, att.key, att.buff, {
				contentType: att.type,
				contentDisposition: `attachment;filename=${sanitizeFilename(att.filename)}`
			});
		}

	},

	async saveArticleAtt(c, attDataList, userId, accountId, emailId) {

		for (let attData of attDataList) {
			attData.userId = userId;
			attData.emailId = emailId;
			attData.accountId = accountId;
			attData.type = attConst.type.EMBED;
			if (!attData.buff) {
				continue;
			}
			await this.putAttIfAbsent(c, attData.key, attData.buff, {
				contentType: attData.mimeType,
				cacheControl: `max-age=259200`,
				contentDisposition: `inline;filename=${sanitizeFilename(attData.filename)}`
			});
			delete attData.buff;
		}

		await orm(c).insert(att).values(attDataList).run();

	},

	async removeByUserIds(c, userIds) {
		await this.removeAttByField(c, 'user_id', userIds);
	},

	async removeByEmailIds(c, emailIds) {
		await this.removeAttByField(c, 'email_id', emailIds);
	},

	selectByEmailIds(c, emailIds) {
		return orm(c).select().from(att).where(
			and(
				inArray(att.emailId, emailIds),
				eq(att.type, attConst.type.ATT)
			))
			.all();
	},

	async removeAttByField(c, fieldName, fieldValues) {

		const sqlList = [];

		fieldValues.forEach(value => {

			sqlList.push(

				c.env.db.prepare(
					`SELECT a.key, a.att_id
						FROM attachments a
							   JOIN (SELECT key
									 FROM attachments
									 GROUP BY key
									 HAVING COUNT (*) = 1) t
									ON a.key = t.key
						WHERE a.${fieldName} = ?;`
					).bind(value)
			)

			sqlList.push(c.env.db.prepare(`DELETE FROM attachments WHERE ${fieldName} = ?`).bind(value))

		});

		const attListResult = await c.env.db.batch(sqlList);

		const delKeyList = attListResult.flatMap(r => r.results ? r.results.map(row => row.key) : []);

		if (delKeyList.length > 0) {
			await this.batchDelete(c, delKeyList);
		}

	},

	async batchDelete(c, keys) {
		if (!keys.length) return;

		const BATCH_SIZE = 1000;

		for (let i = 0; i < keys.length; i += BATCH_SIZE) {
			const batch = keys.slice(i, i + BATCH_SIZE);
			await r2Service.delete(c, batch);
		}

	},

	async removeByAccountId(c, accountId) {
		await this.removeAttByField(c, "account_id", [accountId])
	},

	selectOneByKeys(c, keys) {
		if (!keys || keys.length === 0) {
			return []
		}
		return orm(c).select().from(att).where(inArray(att.key, keys)).orderBy(desc(att.attId)).groupBy(att.key).all();
	}
};

// SECURITY FIX: filenames are user-controlled and used to be written verbatim
// into Content-Disposition. Strip CR/LF (header injection / 500), path
// separators and other control characters, and cap the length.
function sanitizeFilename(filename) {
	if (!filename) {
		return 'file';
	}
	return String(filename)
		.replace(/[\r\n\x00-\x1f\x7f\/\\]/g, '_')
		.slice(0, 200);
}

export default attService;
