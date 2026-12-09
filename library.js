
'use strict';

const { preview: getLinkPreview } = require('linkpeek');
const { isURL } = require('validator');

const nconf = nodebb.require('nconf');
const meta = nodebb.require('./src/meta');
const request = nodebb.require('./src/request');
const cacheCreate = nodebb.require('./src/cacheCreate');
const cache = cacheCreate({
	name: 'link-preview',
	max: 10000,
	ttl: 0,
});
const posts = nodebb.require('./src/posts');
const postsCache = nodebb.require('./src/posts/cache');
const websockets = nodebb.require('./src/socket.io');
const routeHelpers = nodebb.require('./src/routes/helpers');

const controllers = require('./lib/controllers');

const MAX_PREVIEWS_PER_POST = 10;

const plugin = module.exports;

plugin.init = async (params) => {
	const { router /* , middleware , controllers */ } = params;

	routeHelpers.setupAdminPageRoute(router, '/admin/plugins/link-preview', [], controllers.renderAdminPage);
};

plugin.applyDefaults = async (data) => {
	const { plugin, values } = data;

	if (plugin === 'link-preview') {
		['embedHtml', 'embedImage', 'embedAudio', 'embedVideo', 'embedIframe'].forEach((prop) => {
			if (!values.hasOwnProperty(prop)) {
				values[prop] = 'on';
			}
		});
	}

	return data;
};

const TIMEOUT = 3000;
// Statuses whose Response may not carry a body
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

function isSameSite(fromUrl, toUrl) {
	const { hostname: from } = new URL(fromUrl);
	const { hostname: to } = new URL(toUrl);
	return to === from || to === `www.${from}` || `www.${to}` === from;
}

// Lets linkpeek fetch through core's request module, so every hop goes through
// request.check() (reserved IP ranges, DNS-pinned connection, forum allow-list).
// linkpeek asks for redirect: 'manual' and calls this again for each hop.
async function fetchViaCore(input, init) {
	const headers = {};
	for (const [name, value] of Object.entries(init.headers || {})) {
		// lower-case so these replace core's defaults instead of being merged with them
		headers[name.toLowerCase()] = value;
	}
	const { body, response } = await request.getBuffer(String(input), {
		headers,
		redirect: 'manual',
		timeout: TIMEOUT,
	});
	return new Response(NULL_BODY_STATUSES.has(response.status) ? null : body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

async function preview(url) {
	const { userAgent } = await meta.settings.get('link-preview');
	let contentType;
	// Same redirect rule as before: only follow redirects within the same host (or its www. variant)
	const fetchSameSite = async (input, init) => {
		const response = await fetchViaCore(input, init);
		const location = response.headers.get('location');
		if (location && response.status >= 300 && response.status < 400 && !isSameSite(input, new URL(location, input))) {
			throw new Error(`redirect to another host: ${location}`);
		}
		contentType = response.headers.get('content-type') || undefined;
		return response;
	};

	try {
		const result = await getLinkPreview(url, {
			fetch: fetchSameSite,
			timeout: TIMEOUT,
			userAgent: (userAgent && userAgent.trim()) || undefined,
		});
		const hostname = new URL(result.url).hostname.replace(/^www\./, '');
		const preview = {
			url: result.url,
			title: result.title || '',
			description: result.description || '',
			// linkpeek falls back to the hostname, which the template already shows next to the site name
			siteName: result.siteName !== hostname ? result.siteName : undefined,
			mediaType: result.mediaType,
			contentType: contentType && contentType.split(';')[0].trim(),
			images: result.image ? [result.image] : [],
			favicons: result.favicon ? [result.favicon] : [],
		};
		// winston.verbose(`[link-preview] ${preview.url} (${preview.contentType}, cache: miss)`);
		cache.set(`link-preview:${url}`, preview);

		return preview;
	} catch {
		// winston.verbose(`[link-preview] ${url} (invalid, cache: miss)`);
		cache.set(`link-preview:${url}`, { url });
	}
}

function isExternalLink(urlString) {
	let urlObj;
	let baseUrlObj;
	try {
		urlObj = new URL(urlString, nconf.get('url'));
		baseUrlObj = nconf.get('url_parsed');
	} catch (err) {
		return false;
	}

	if (urlObj.host === null) {
		return false;
	}

	const sameHost = urlObj.host === baseUrlObj.host &&
		urlObj.protocol === baseUrlObj.protocol &&
		(nconf.get('relative_path').length > 0 ? urlObj.pathname.indexOf(nconf.get('relative_path')) === 0 : true);
	return !sameHost;
}

function buildRel(externalBlank, nofollow) {
	const rel = [];
	if (externalBlank) {
		rel.push('noopener', 'noreferrer');
	}
	if (nofollow) {
		rel.push('nofollow', 'ugc');
	}
	return rel.join(' ');
}

function externalLinkAttrs(url, md) {
	const isExternal = isExternalLink(url);
	return {
		targetAttr: (md.externalBlank && isExternal) ? '_blank' : '',
		relAttr: isExternal ? buildRel(md.externalBlank, md.nofollow) : '',
		showExternalIcon: md.externalMark && isExternal,
	};
}

async function process(content, { type, pid, tid, attachments }) {
	const inlineTypes = ['default', 'activitypub.article'];
	const processInline = inlineTypes.includes(type);
	const { embedHtml, embedImage, embedAudio, embedVideo, embedIframe } = await meta.settings.get('link-preview');
	if (![embedHtml, embedImage, embedAudio, embedVideo, embedIframe].some(prop => prop === 'on')) {
		return content;
	}

	const markdownSettings = await meta.settings.get('markdown');
	const md = {
		externalBlank: markdownSettings.externalBlank === 'on',
		externalMark: markdownSettings.externalMark === 'on',
		nofollow: markdownSettings.nofollow === undefined ? true : markdownSettings.nofollow === 'on',
	};

	const requests = new Map();
	let attachmentHtml = '';
	let placeholderHtml = '';
	let hits = [];

	// Parse inline urls
	const anchorRegex = /<a [^>]+>.*?<\/a>/gi;
	let match = anchorRegex.exec(content);
	while (match !== null) {
		const { index } = match;
		const { length } = match[0];
		const before = content.slice(Math.max(0, index - 20), index);
		const after = content.slice(index + length, index + length + 20);
		const wrapped = before.trim().endsWith('<p dir="auto">') || before.trim().endsWith('<p>');
		const closed = after.trim().startsWith('</p>');

		if (!wrapped || !closed) {
			match = anchorRegex.exec(content);
			continue;
		}

		const urlMatch = match[0].match(/href=["'](.*?)["']/);
		let url = urlMatch ? decodeURI(urlMatch[1]) : '';
		const text = match[0].replace(/<[^>]+>/g, ''); // Strip tags to get text
		if (url !== text) {
			match = anchorRegex.exec(content);
			continue;
		}

		// Otherwise, process the anchor...

		if (url.startsWith('//')) { // Handle protocol-relative URLs
			url = `${nconf.get('url_parsed').protocol}${url}`;
		} else if (!url.startsWith('http')) { // Handle relative URLs
			url = `${nconf.get('url')}${url.startsWith('/') ? url : `/${url}`}`;
		}

		if (processInline) {
			// eslint-disable-next-line no-await-in-loop
			const html = await handleSpecialEmbed(url);
			if (html) {
				requests.delete(url);
				hits.push({ index, length, html });
				match = anchorRegex.exec(content);
				continue;
			}
		}

		// Inline url takes precedence over attachment
		requests.set(url, {
			type: 'inline',
			index,
			length,
		});

		match = anchorRegex.exec(content);
	}

	// Post attachments
	if (pid && Array.isArray(attachments) && attachments.length) {
		const attachmentData = await posts.attachments.getAttachments(attachments);
		await Promise.all(attachmentData.filter(Boolean).map(async (attachment) => {
			const { url, _type } = attachment;
			const isInlineImage = new RegExp(`<img.+?src="${url}".+?>`).test(content);
			if (isInlineImage) {
				return;
			}

			const special = await handleSpecialEmbed(url);
			if (special) {
				attachmentHtml += special;
				return;
			}

			// ActivityPub attachments
			if (attachment.hasOwnProperty('mediaType') && attachment.mediaType) {
				switch (true) {
					case attachment.mediaType.startsWith('video/'): {
						cache.set(`link-preview:${url}`, {
							...attachment,
							contentType: attachment.mediaType,
							mediaType: 'video',
						});
						break;
					}

					case attachment.mediaType.startsWith('image/'): {
						cache.set(`link-preview:${url}`, {
							...attachment,
							contentType: attachment.mediaType,
							mediaType: 'image',
						});
						break;
					}

					case attachment.mediaType === 'text/plain': {
						cache.set(`link-preview:${url}`, {
							...attachment,
							contentType: attachment.mediaType,
							mediaType: 'iframe',
						});
						break;
					}
				}
			}

			const type = _type || 'attachment';
			requests.set(url, { type });
		}));
	}

	// Render cache hits immediately
	const cold = new Set();
	await Promise.all(Array.from(requests.keys()).slice(0, MAX_PREVIEWS_PER_POST).map(async (url) => {
		const options = requests.get(url);
		const cached = cache.get(`link-preview:${url}`);
		if (cached) {
			const html = await render(cached, md);
			if (html) {
				switch (options.type) {
					case 'inline': {
						if (processInline) {
							const { index, length } = options;
							hits.push({ index, length, html });
						}
						break;
					}

					case 'attachment': {
						attachmentHtml += html;
						break;
					}
				}
			}
		} else {
			if (options.type === 'attachment') {
				const { targetAttr, relAttr, showExternalIcon } = externalLinkAttrs(url, md);
				const target = targetAttr ? ` target="${targetAttr}"` : '';
				const rel = relAttr ? ` rel="${relAttr}"` : '';
				const icon = showExternalIcon ? ' <i class="fa fa-external-link small external-link-icon"></i>' : '';
				placeholderHtml += `<p><a href="${url}"${target}${rel}>${url}${icon}</a></p>`;
			}
			cold.add(url);
		}
	}));

	// Start preview for cache misses, but continue for now so as to not block response
	if (cold.size) {
		const coldArr = Array.from(cold);
		const failures = new Set();
		let successes = [];
		Promise.all(coldArr.map(preview)).then(async (previews) => {
			await Promise.all(previews.map(async (preview, idx) => {
				if (!preview) {
					return;
				}

				const url = coldArr[idx];
				const options = requests.get(url);
				const parsedUrl = new URL(url);
				preview.hostname = parsedUrl.hostname;

				const html = await render(preview, md);
				if (html) {
					switch (options.type) {
						case 'inline': {
							if (processInline) {
								const { index, length } = options;
								successes.push({ index, length, html });
							}
							break;
						}

						case 'attachment': {
							attachmentHtml += html;
							break;
						}
					}
				} else if (options.type === 'attachment') {
					// Preview failed, put back in placeholders
					failures.add(url);
				}
			}));

			const placeholderHtml = Array.from(failures).reduce((html, cur) => {
				const { targetAttr, relAttr, showExternalIcon } = externalLinkAttrs(cur, md);
				const target = targetAttr ? ` target="${targetAttr}"` : '';
				const rel = relAttr ? ` rel="${relAttr}"` : '';
				const icon = showExternalIcon ? ' <i class="fa fa-external-link small external-link-icon"></i>' : '';
				html += `<p><a href="${cur}"${target}${rel}>${cur}${icon}</a></p>`;
				return html;
			}, '');
			let modified = content;

			successes = successes.sort((a, b) => b.index - a.index);
			successes.forEach(({ html, index, length }) => {
				modified =
					modified.slice(0, index) +
					html +
					modified.slice(index + length);
			});
			modified += attachmentHtml ? `\n\n<div class="row mt-3">${attachmentHtml}</div>` : '';
			modified += placeholderHtml ? `\n\n<div class="row mt-3"><div class="col-12 mt-3">${placeholderHtml}</div></div>` : '';

			// bust posts cache item
			if (pid) {
				const cache = postsCache.getOrCreate();
				const cacheKey = `${String(pid)}|${type}`;
				cache.set(cacheKey, modified);

				// fire post edit event with mocked data
				if (type === 'default' && tid) {
					websockets.in(`topic_${tid}`).emit('event:post_edited', {
						post: {
							tid,
							pid,
							changed: true,
							content: modified,
						},
						topic: {},
					});
				}
			}
		});
	}

	let modified = content;

	hits = hits.sort((a, b) => b.index - a.index);
	hits.forEach(({ html, index, length }) => {
		modified =
			modified.slice(0, index) +
			html +
			modified.slice(index + length);
	});
	modified += attachmentHtml ? `\n\n<div class="row mt-3"><div class="col-12 mt-3">${attachmentHtml}</div></div>` : '';
	modified += placeholderHtml ? `\n\n<div class="row mt-3"><div class="col-12 mt-3">${placeholderHtml}</div></div>` : '';
	return modified;
}

async function render(preview, md) {
	const { app } = nodebb.require('./src/webserver');
	const { embedHtml, embedImage, embedAudio, embedVideo, embedIframe } = await meta.settings.get('link-preview');

	// winston.verbose(`[link-preview] ${preview.url} (${preview.contentType || 'invalid'}, cache: hit)`);

	if (!preview.contentType) {
		return false;
	}

	const { targetAttr, relAttr, showExternalIcon } = externalLinkAttrs(preview.url, md);
	preview.targetAttr = targetAttr;
	preview.relAttr = relAttr;
	preview.showExternalIcon = showExternalIcon;

	if (embedHtml && preview.contentType.startsWith('text/html')) {
		return await app.renderAsync('partials/link-preview/html', preview);
	}

	if (embedImage && preview.contentType.startsWith('image/')) {
		return await app.renderAsync('partials/link-preview/image', preview);
	}

	if (embedAudio && preview.contentType.startsWith('audio/')) {
		return await app.renderAsync('partials/link-preview/audio', preview);
	}

	if (embedVideo && preview.contentType.startsWith('video/')) {
		return await app.renderAsync('partials/link-preview/video', preview);
	}

	if (embedIframe && preview.contentType === 'text/plain' && preview.mediaType === 'iframe') {
		return await app.renderAsync('partials/link-preview/iframe', preview);
	}

	return false;
}

async function handleSpecialEmbed(url) {
	const { app } = nodebb.require('./src/webserver');
	const { hostname, searchParams, pathname } = new URL(url);
	const { embedYoutube, embedVimeo, embedTiktok } = await meta.settings.get('link-preview');

	if (embedYoutube === 'on' && ['youtube.com', 'www.youtube.com', 'youtu.be'].some(x => hostname === x)) {
		let video;
		let short = false;
		if (hostname === 'youtu.be') {
			video = pathname.slice(1);
		} else if (pathname.startsWith('/shorts')) {
			video = pathname.split('/')[2];
			short = true;
		} else if (pathname.startsWith('/live')) {
			video = pathname.split('/')[2];
		} else {
			video = searchParams.get('v');
		}
		const html = await app.renderAsync(short ? 'partials/link-preview/youtube-short' : 'partials/link-preview/youtube', { video });
		return html;
	}

	if (embedVimeo === 'on' && hostname === 'vimeo.com') {
		const video = pathname.slice(1);
		const html = await app.renderAsync('partials/link-preview/vimeo', { video });

		return html;
	}

	if (embedTiktok === 'on' && ['tiktok.com', 'www.tiktok.com'].some(x => hostname === x)) {
		const video = pathname.split('/')[3];
		const html = await app.renderAsync('partials/link-preview/tiktok', { video });

		return html;
	}

	return false;
}

// Exposed for the tests in test/index.js
plugin.preview = preview;

plugin.onParse = async (payload) => {
	if (typeof payload === 'string') { // raw
		const type = 'default';
		payload = await process(payload, { type });
	} else if (payload && payload.type !== 'plaintext' && payload.postData && payload.postData.content) { // post
		const { content, pid, tid, attachments } = payload.postData;
		const { type } = payload;
		payload.postData.content = await process(content, { type, pid, tid, attachments });
	}

	return payload;
};

plugin.onPost = async ({ post }) => {
	if (post.hasOwnProperty('_activitypub')) {
		return; // no attachment parsing for content from activitypub; attachments saved via notes.assert
	}

	// Only match standalone URLs on their own line
	const lines = post.content.split('\n');
	const urls = [...new Set(lines.filter(line => isURL(line)))].slice(0, MAX_PREVIEWS_PER_POST);

	let previews = await Promise.all(urls.map(async url => await preview(url)));
	previews = previews.filter(Boolean);
	previews = previews.map(({ url, contentType: mediaType }) => ({
		type: 'inline',
		url,
		mediaType,
	})).filter(Boolean);

	posts.attachments.update(post.pid, previews);
};

plugin.addAdminNavigation = (header) => {
	header.plugins.push({
		route: '/plugins/link-preview',
		icon: 'fa-tint',
		name: 'Link Preview',
	});

	return header;
};

plugin.filterAdminCacheGet = function (caches) {
	caches['link-preview'] = cache;
	return caches;
};

