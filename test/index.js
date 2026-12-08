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
const http = require('http');

const db = nodebb.require('./test/mocks/databasemock');
const nconf = nodebb.require('nconf');

// Fixture pages, served from the forum's own hostname: core's request module
// allows that host, while every other private address stays blocked.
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
	let host;
	let lastUserAgent;
	let meta;
	let plugin;

	before((done) => {
		// Required here: NodeBB core has to finish loading before the plugin pulls in its modules
		meta = nodebb.require('./src/meta');
		plugin = require('../library');
		host = nconf.get('url_parsed').hostname;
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
		server.listen(0, host, () => {
			base = `http://${host}:${server.address().port}`;
			done();
		});
	});

	after((done) => {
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

	it('should not fetch private addresses outside the allow-list', async () => {
		// The fixture server again, under a loopback name that is not the forum's own
		const loopback = host === 'localhost' ? '127.0.0.1' : 'localhost';
		assert.strictEqual(await plugin.preview(`http://${loopback}:${server.address().port}/og`), undefined);
		assert.strictEqual(await plugin.preview('http://10.0.0.5/'), undefined);
		assert.strictEqual(await plugin.preview('http://169.254.169.254/latest/meta-data/'), undefined);
	});

	it('should send the default User-Agent when none is configured', async () => {
		await plugin.preview(`${base}/og?ua=default`);
		assert.strictEqual(lastUserAgent, 'Twitterbot/1.0');
	});

	it('should send the User-Agent configured in the plugin settings', async () => {
		await meta.settings.set('link-preview', { userAgent: 'MyForumBot/1.0 (+https://example.org)' });
		await plugin.preview(`${base}/og?ua=custom`);
		assert.strictEqual(lastUserAgent, 'MyForumBot/1.0 (+https://example.org)');
	});
});
