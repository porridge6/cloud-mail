const kvObjService = {

	async putObj(c, key, content, metadata) {
		await c.env.kv.put(key, content, { metadata: metadata });
	},

	async deleteObj(c, keys) {

		if (typeof keys === 'string') {
			keys = [keys];
		}

		if (keys.length === 0) {
			return;
		}

		await Promise.all(keys.map( key => c.env.kv.delete(key)));
	},

	async getObj(c, key) {
		const obj = await c.env.kv.getWithMetadata(key, { type: "arrayBuffer"});
		if (!obj.value) {
			return null;
		}

		return new Response(obj.value, {
			headers: {
				'Content-Type': obj.metadata?.contentType || 'application/octet-stream',
				'Content-Disposition': obj.metadata?.contentDisposition || null,
				'Cache-Control': obj.metadata?.cacheControl || null
			}
		});
	},

	async toObjResp(c, key) {

		// SECURITY FIX: a missing object used to make getObj return null,
		// which the caller returned as a Response and crashed the Worker
		// (Cloudflare 500 / 1101) — a 200-vs-500 existence oracle. Answer
		// 404 with an empty body instead.
		const obj = await this.getObj(c, key);

		if (!obj) {
			return new Response(null, { status: 404 });
		}

		return obj;

	}

};

export default kvObjService;
