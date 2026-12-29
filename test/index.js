/**
 * You can run these tests by executing `npx mocha test/plugins-installed.js`
 * from the NodeBB root folder. The regular test runner will also run these
 * tests.
 *
 * Keep in mind tests do not activate all plugins, so if you are testing
 * hook listeners, socket.io, or mounted routes, you will need to add your
 * plugin to `config.json`, e.g.
 *
 * {
 *     "test_plugins": [
 *         "nodebb-plugin-link-preview"
 *     ]
 * }
 */

'use strict';

/* globals describe, it, before, after, beforeEach */

const assert = require('assert');
const dns = require('dns');
const http = require('http');

const db = nodebb.require('./test/mocks/databasemock');
const nconf = nodebb.require('nconf');

// Fixture pages, served on loopback under FIXTURE_HOST. linkpeek refuses
// localhost and IP literals by name, and core's request module refuses private
// answers unless the host is on its allow-list, so the tests put FIXTURE_HOST
// on that allow-list and resolve it to 127.0.0.1.
const FIXTURE_HOST = 'link-preview-fixture.test';
const pages = {
	'/sjis': {
		type: 'text/html; charset=Shift_JIS',
		// <title>価格.com</title>
		body: Buffer.concat([
			Buffer.from('<html><head><title>'),
			Buffer.from([0x89, 0xbf, 0x8a, 0x69]),
			Buffer.from('.com</title></head><body></body></html>'),
		]),
	},
	'/euc-kr': {
		type: 'text/html',
		// <meta charset="euc-kr"><title>예스24</title>
		body: Buffer.concat([
			Buffer.from('<html><head><meta charset="euc-kr"><title>'),
			Buffer.from([0xbf, 0xb9, 0xbd, 0xba]),
			Buffer.from('24</title></head></html>'),
		]),
	},
	'/og': {
		type: 'text/html; charset=utf-8',
		body: Buffer.from(`<html><head>
			<title>Page title</title>
			<meta property="og:title" content="  ">
			<meta property="og:description" content="A description">
			<meta property="og:image" content="/cover.png">
		</head><body><img src="/pixel.gif"></body></html>`),
	},
	'/image.png': {
		type: 'image/png',
		body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	},
};

describe('nodebb-plugin-link-preview', () => {
	let server;
	let base;
	let lastUserAgent;
	let allowList;
	const { lookup } = dns.promises;
	let meta;
	let plugin;

	before(async () => {
		// Required here: NodeBB core has to finish loading before the plugin pulls in its modules
		meta = nodebb.require('./src/meta');
		plugin = require('../library');
		({ allowList } = nodebb.require('./src/ssrf'));
		// The first request check rebuilds the allow-list, so let that happen before adding to it
		await nodebb.require('./src/request').check(nconf.get('url'));
		allowList.add(FIXTURE_HOST);
		dns.promises.lookup = (hostname, options) => {
			if (hostname !== FIXTURE_HOST) {
				return lookup(hostname, options);
			}
			const address = { address: '127.0.0.1', family: 4 };
			return Promise.resolve(options && options.all ? [address] : address);
		};
		server = http.createServer((req, res) => {
			lastUserAgent = req.headers['user-agent'];
			const { pathname } = new URL(req.url, 'http://fixture');
			if (pathname === '/redirect-same') {
				res.writeHead(301, { location: '/og' }).end();
				return;
			}
			if (pathname === '/redirect-other') {
				res.writeHead(302, { location: 'http://other-host.invalid/og' }).end();
				return;
			}
			const page = pages[pathname];
			if (!page) {
				res.writeHead(404).end();
				return;
			}
			res.writeHead(200, { 'content-type': page.type }).end(page.body);
		});
		await new Promise((resolve) => {
			server.listen(0, '127.0.0.1', resolve);
		});
		base = `http://${FIXTURE_HOST}:${server.address().port}`;
	});

	after((done) => {
		dns.promises.lookup = lookup;
		allowList.delete(FIXTURE_HOST);
		server.close(done);
	});

	beforeEach(async () => {
		await meta.settings.set('link-preview', { userAgent: '' });
	});

	it('should load config object', async () => {
		const config = await db.getObject('config');
		assert(config);
	});

	it('should decode a Shift_JIS page using the charset in the header', async () => {
		const preview = await plugin.preview(`${base}/sjis`);
		assert.strictEqual(preview.title, '価格.com');
		assert.strictEqual(preview.contentType, 'text/html');
	});

	it('should decode an EUC-KR page using <meta charset>', async () => {
		const preview = await plugin.preview(`${base}/euc-kr`);
		assert.strictEqual(preview.title, '예스24');
	});

	it('should fall back to <title> when og:title is blank and resolve relative images', async () => {
		const preview = await plugin.preview(`${base}/og`);
		assert.strictEqual(preview.title, 'Page title');
		assert.strictEqual(preview.description, 'A description');
		assert.deepStrictEqual(preview.images, [`${base}/cover.png`]);
		assert.strictEqual(preview.mediaType, 'website');
	});

	it('should report a direct image link as an image', async () => {
		const preview = await plugin.preview(`${base}/image.png`);
		assert.strictEqual(preview.mediaType, 'image');
		assert.strictEqual(preview.contentType, 'image/png');
	});

	it('should follow a redirect on the same host', async () => {
		const preview = await plugin.preview(`${base}/redirect-same`);
		assert.strictEqual(preview.url, `${base}/og`);
		assert.strictEqual(preview.title, 'Page title');
	});

	it('should not follow a redirect to another host', async () => {
		const preview = await plugin.preview(`${base}/redirect-other`);
		assert.strictEqual(preview, undefined);
	});

	it('should not fetch private addresses', async () => {
		// The fixture server again, by loopback name and address instead of FIXTURE_HOST
		const { port } = server.address();
		assert.strictEqual(await plugin.preview(`http://localhost:${port}/og`), undefined);
		assert.strictEqual(await plugin.preview(`http://127.0.0.1:${port}/og`), undefined);
		assert.strictEqual(await plugin.preview('http://10.0.0.5/'), undefined);
		assert.strictEqual(await plugin.preview('http://169.254.169.254/latest/meta-data/'), undefined);
	});

	it('should send the default User-Agent when none is configured', async () => {
		await plugin.preview(`${base}/og?ua=default`);
		assert.strictEqual(lastUserAgent, 'Twitterbot/1.0');
	});

	it('should escape a malicious attachment URL in the failure placeholder', async () => {
		await meta.settings.set('link-preview', {
			userAgent: '',
			embedHtml: 'on',
			embedImage: 'on',
			embedAudio: 'on',
			embedVideo: 'on',
			embedIframe: 'on',
		});
		const crypto = require('crypto');
		const url = 'https://example.invalid/x.pdf#"><img src=x onerror="alert(1)">';
		const hash = crypto.createHash('sha256').update(url).digest('hex');
		await db.setObject(`attachment:${hash}`, {
			url,
			mediaType: 'application/pdf',
		});
		try {
			const payload = await plugin.onParse({
				type: 'default',
				postData: {
					content: '<p>see attachment</p>',
					pid: 999999,
					attachments: [hash],
				},
			});
			const { content } = payload.postData;
			assert.ok(content.includes('&quot;&gt;&lt;img'), `placeholder URL not escaped: ${content}`);
			assert.ok(!content.includes('<img src=x'), `injected tag present: ${content}`);
			assert.ok(!content.includes('onerror="alert'), `injected handler present: ${content}`);
		} finally {
			await db.delete(`attachment:${hash}`);
		}
	});

	it('should not render a javascript: attachment URL as a preview', async () => {
		await meta.settings.set('link-preview', {
			userAgent: '',
			embedHtml: 'on',
			embedImage: 'on',
			embedAudio: 'on',
			embedVideo: 'on',
			embedIframe: 'on',
		});
		const crypto = require('crypto');
		const url = "javascript:void(parent.__xss='attack:'+parent.document.domain)";
		const hash = crypto.createHash('sha256').update(url).digest('hex');
		await db.setObject(`attachment:${hash}`, {
			url,
			mediaType: 'text/plain',
		});
		try {
			const payload = await plugin.onParse({
				type: 'default',
				postData: {
					content: '<p>see attachment</p>',
					pid: 999999,
					attachments: [hash],
				},
			});
			const { content } = payload.postData;
			assert.ok(!content.includes('<iframe'), `iframe rendered for javascript: URL: ${content}`);
			assert.ok(!content.includes('javascript:'), `javascript: URL leaked into content: ${content}`);
			assert.ok(!content.includes('__xss'), `payload leaked into content: ${content}`);
		} finally {
			await db.delete(`attachment:${hash}`);
		}
	});

	it('should send the User-Agent configured in the plugin settings', async () => {
		await meta.settings.set('link-preview', { userAgent: 'MyForumBot/1.0 (+https://example.org)' });
		await plugin.preview(`${base}/og?ua=custom`);
		assert.strictEqual(lastUserAgent, 'MyForumBot/1.0 (+https://example.org)');
	});
});
