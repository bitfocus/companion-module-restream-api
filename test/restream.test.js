// Offline tests for the Restream module. No network, no real tokens:
// Companion's InstanceBase is replaced with a recorder and axios is given a fake adapter.
process.env.RESTREAM_MODULE_TEST = '1'

const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

// --- Fake Companion base -------------------------------------------------------------------
const realBase = require('@companion-module/base')

class FakeInstanceBase {
	constructor() {
		this.logs = []
		this.statuses = []
		this.savedConfigs = []
		this.actionDefs = null
		this.feedbackDefs = null
		this.variableDefs = null
		this.variableValues = {}
	}
	log(level, message) {
		this.logs.push({ level, message })
	}
	updateStatus(status, message) {
		this.statuses.push({ status, message })
	}
	saveConfig(config) {
		this.savedConfigs.push({ ...config })
	}
	setActionDefinitions(defs) {
		this.actionDefs = defs
	}
	setFeedbackDefinitions(defs) {
		this.feedbackDefs = defs
	}
	setVariableDefinitions(defs) {
		this.variableDefs = defs
	}
	setVariableValues(values) {
		Object.assign(this.variableValues, values)
	}
	checkFeedbacks() {}
}

const basePath = require.resolve('@companion-module/base', { paths: [path.join(__dirname, '..')] })
require.cache[basePath].exports = { ...realBase, InstanceBase: FakeInstanceBase }

const axios = require('axios')
const ModuleInstance = require('../main.js')
const { InstanceStatus } = realBase

// --- Fake Restream API ---------------------------------------------------------------------
// Fake values only. The tests also check that none of them ever reaches a log line.
const FAKE_SECRET = 'fake-client-secret-value'
const OLD_TOKEN = 'fake-access-token-old'
const NEW_TOKEN = 'fake-access-token-new'
const OLD_REFRESH = 'fake-refresh-token-old'
const NEW_REFRESH = 'fake-refresh-token-new'

const PLATFORMS = [
	{ id: 1, name: 'Twitch' },
	{ id: 5, name: 'YouTube' },
	{ id: 37, name: 'Facebook' },
	{ id: 99, name: 'Instagram' },
]
const CHANNELS = [
	{ id: 101, streamingPlatformId: 1, displayName: 'pb-twitch', enabled: true },
	{ id: 102, streamingPlatformId: 5, displayName: 'pb-youtube', enabled: false },
	{ id: 103, streamingPlatformId: 37, displayName: 'pb-facebook', enabled: true },
	{ id: 104, streamingPlatformId: 99, displayName: 'pb-instagram', enabled: false },
]

let server // per-test fake server state
let unhandled = []
const onUnhandled = (reason) => unhandled.push(reason)

function makeServer() {
	return {
		validToken: OLD_TOKEN,
		calls: [], // "METHOD /path"
		metaStatus: {}, // channel id -> status to return instead of 200
		refresh: async () => ({ status: 200, data: { accessToken: NEW_TOKEN, refreshToken: NEW_REFRESH } }),
		refreshDelayMs: 0,
	}
}

function respond(config, status, data) {
	const response = { status, statusText: String(status), data, headers: {}, config, request: {} }
	if (config.validateStatus ? config.validateStatus(status) : status >= 200 && status < 300) return response
	throw new axios.AxiosError(
		`Request failed with status code ${status}`,
		status >= 500 ? 'ERR_BAD_RESPONSE' : 'ERR_BAD_REQUEST',
		config,
		{},
		response,
	)
}

async function fakeAdapter(config) {
	const url = config.url.startsWith('http') ? new URL(config.url).pathname : config.url
	const p = url.replace(/^\/v2/, '')
	const method = (config.method || 'get').toUpperCase()
	server.calls.push(`${method} ${p}`)

	if (p === '/oauth/token') {
		if (server.refreshDelayMs) await new Promise((r) => setTimeout(r, server.refreshDelayMs))
		const r = await server.refresh()
		if (r.networkError) {
			throw new axios.AxiosError('connect ECONNREFUSED', 'ECONNREFUSED', config, {}, undefined)
		}
		if (r.status === 200 && r.data && r.data.accessToken) server.validToken = r.data.accessToken
		return respond(config, r.status, r.data)
	}
	if (p === '/platform/all') return respond(config, 200, PLATFORMS)

	// Everything else needs the current access token
	const auth = config.headers && (config.headers.Authorization || config.headers.get?.('Authorization'))
	if (auth !== `Bearer ${server.validToken}`) {
		return respond(config, 401, { error: { statusCode: 401, message: 'Invalid token: access token is invalid' } })
	}

	if (p === '/user/profile') return respond(config, 200, { id: 1, username: 'test' })
	if (p === '/user/channel/all')
		return respond(
			config,
			200,
			CHANNELS.map((c) => ({ ...c })),
		)
	let m = p.match(/^\/user\/channel-meta\/(\d+)$/)
	if (m && method === 'GET') {
		const status = server.metaStatus[m[1]]
		if (status) return respond(config, status, { error: { statusCode: status, message: 'Bad Request' } })
		return respond(config, 200, { title: `Title ${m[1]}`, description: `Description ${m[1]}` })
	}
	m = p.match(/^\/user\/channel\/(\d+)$/)
	if (m && method === 'PATCH') {
		if (server.patchStatus) return respond(config, server.patchStatus, { error: { message: 'Server error' } })
		return respond(config, 200, '')
	}
	return respond(config, 404, { error: { message: 'Not found' } })
}

async function startModule() {
	const inst = new ModuleInstance({})
	await inst.init({
		pollTime: '10',
		clientID: 'fake-client-id',
		clientSecret: FAKE_SECRET,
		redirectURL: 'http://localhost:8081',
		accessToken: OLD_TOKEN,
		refreshToken: OLD_REFRESH,
	})
	return inst
}

const count = (inst, level, text) =>
	inst.logs.filter((l) => (!level || l.level === level) && (!text || l.message.includes(text))).length
const callCount = (text) => server.calls.filter((c) => c === text).length
const lastStatus = (inst) => inst.statuses[inst.statuses.length - 1]

function assertNoSecretsLogged(inst) {
	for (const l of inst.logs) {
		for (const s of [FAKE_SECRET, OLD_TOKEN, NEW_TOKEN, OLD_REFRESH, NEW_REFRESH]) {
			assert.ok(!l.message.includes(s), `log line leaks a credential: ${l.message}`)
		}
	}
}

let consoleLog
beforeEach(() => {
	server = makeServer()
	unhandled = []
	process.on('unhandledRejection', onUnhandled)
	axios.defaults.adapter = fakeAdapter
	consoleLog = console.log
	console.log = () => {} // the module prints debug chatter to stdout
})

afterEach(async () => {
	console.log = consoleLog
	// give any stray promise a chance to surface
	await new Promise((r) => setImmediate(r))
	process.off('unhandledRejection', onUnhandled)
	assert.deepEqual(unhandled, [], 'there must be no unhandled promise rejections')
})

// --- Tests ---------------------------------------------------------------------------------

test('one channel whose meta returns 400: one warning, no repeats, other channels keep working', async () => {
	server.metaStatus['104'] = 400
	const inst = await startModule()
	try {
		assert.equal(lastStatus(inst).status, InstanceStatus.Ok)

		// One warn line that names the channel and the path, and no error lines
		assert.equal(count(inst, 'warn', 'Channel meta not available'), 1)
		const warn = inst.logs.find((l) => l.message.includes('Channel meta not available'))
		assert.match(warn.message, /Instagram \(pb-instagram\)/)
		assert.match(warn.message, /GET \/user\/channel-meta\/104 returned 400/)
		assert.equal(count(inst, 'error'), 0)

		// Other channels have their meta, variables and actions
		const byId = Object.fromEntries(inst.channels.map((c) => [c.id, c]))
		assert.equal(byId[101].meta.title, 'Title 101')
		assert.equal(byId[103].meta.title, 'Title 103')
		assert.deepEqual(byId[104].meta, {})
		assert.equal(inst.variableValues.channel_101_title, 'Title 101')
		assert.equal(inst.variableValues.channel_102_description, 'Description 102')
		assert.ok(inst.actionDefs.ChangeChannelState)
		assert.equal(inst.actionDefs.ChangeChannelState.options[0].choices.length, 4)

		// Feedback still answers for every channel, including the one without meta
		const fb = inst.feedbackDefs.ChannelState.callback
		assert.equal(fb({ options: { channel: '101', enabled: 'true' } }), true)
		assert.equal(fb({ options: { channel: '104', enabled: 'true' } }), false)

		// More polls: the failing meta is not requested again and nothing new is logged
		const logsBefore = inst.logs.length
		for (let i = 0; i < 5; i++) await inst.poll()
		assert.equal(callCount('GET /user/channel-meta/104'), 1)
		assert.equal(callCount('GET /user/channel-meta/101'), 6)
		assert.equal(inst.logs.length, logsBefore)

		// 30 minutes later it is retried; still failing -> still no second warning
		inst._metaSkip.get('104').until = 0
		await inst.poll()
		assert.equal(callCount('GET /user/channel-meta/104'), 2)
		assert.equal(count(inst, 'warn', 'Channel meta not available'), 1)

		// Later it works again -> info line, meta and variables appear
		inst._metaSkip.get('104').until = 0
		delete server.metaStatus['104']
		await inst.poll()
		assert.equal(count(inst, 'info', 'Channel meta is readable again'), 1)
		assert.equal(inst.channels.find((c) => c.id === 104).meta.title, 'Title 104')
		assert.equal(inst.variableValues.channel_104_title, 'Title 104')
		assertNoSecretsLogged(inst)
	} finally {
		await inst.destroy()
	}
})

test('expired token: two requests in flight share one refresh, both retry and succeed', async () => {
	const inst = await startModule()
	try {
		// The access token expires (Restream access tokens last one hour)
		server.validToken = 'token-the-module-does-not-have'
		server.refreshDelayMs = 30 // keep the refresh in flight while the second 401 arrives
		const realRefresh = server.refresh
		server.refresh = async () => {
			const r = await realRefresh()
			server.validToken = NEW_TOKEN
			return r
		}

		const before = { all: callCount('GET /user/channel/all'), meta: callCount('GET /user/channel-meta/101') }
		const [channels, meta] = await Promise.all([
			inst.apiWrapper({ method: 'get', url: '/user/channel/all' }),
			inst.apiWrapper({ method: 'get', url: '/user/channel-meta/101' }),
		])
		assert.equal(channels.length, 4)
		assert.equal(meta.title, 'Title 101')

		assert.equal(callCount('POST /oauth/token'), 1, 'only one refresh request')
		assert.equal(callCount('GET /user/channel/all') - before.all, 2, 'one 401 and one retry')
		assert.equal(callCount('GET /user/channel-meta/101') - before.meta, 2, 'one 401 and one retry')

		// Tokens saved once, status OK, nothing logged as an error
		assert.equal(inst.savedConfigs.length, 1)
		assert.equal(inst.savedConfigs[0].accessToken, NEW_TOKEN)
		assert.equal(inst.savedConfigs[0].refreshToken, NEW_REFRESH)
		assert.equal(inst.config.accessToken, NEW_TOKEN)
		assert.equal(lastStatus(inst).status, InstanceStatus.Ok)
		assert.equal(count(inst, 'error'), 0)
		assert.equal(count(inst, 'info', 'Refresh Token Success'), 1)
		assert.equal(inst._refreshPromise, null)

		// The hourly path that used to restart the module: expiry during a poll
		server.validToken = 'expired-again'
		server.refresh = async () => {
			server.validToken = 'fake-access-token-third'
			return { status: 200, data: { accessToken: 'fake-access-token-third', refreshToken: NEW_REFRESH } }
		}
		await inst.poll()
		assert.equal(count(inst, 'error'), 0)
		assert.equal(count(inst, null, 'Unknown Error'), 0)
		assert.equal(inst.channels.length, 4)
		assert.equal(inst.pollInProgress, false)
		assertNoSecretsLogged(inst)
	} finally {
		await inst.destroy()
	}
})

test('failed refresh: no crash, clear error status, backoff, then recovery', async () => {
	const inst = await startModule()
	try {
		server.validToken = 'token-the-module-does-not-have'
		server.refresh = async () => ({ status: 400, data: { error: 'invalid_grant', error_description: 'Invalid grant' } })

		// A poll during the failure resolves (does not throw) and sets a readable status
		await inst.poll()
		assert.equal(callCount('POST /oauth/token'), 1)
		assert.equal(lastStatus(inst).status, InstanceStatus.AuthenticationFailure)
		assert.match(lastStatus(inst).message, /Token refresh refused \(400\)/)
		assert.equal(count(inst, 'error', 'Token refresh refused by Restream (POST /oauth/token): 400'), 1)
		assert.equal(inst.pollInProgress, false)
		assert.equal(inst.channels.length, 4, 'keeps the last good channel list')
		// Stored tokens are kept (v0.1.1 wiped them on a 400)
		assert.equal(inst.config.refreshToken, OLD_REFRESH)
		assert.equal(inst.savedConfigs.length, 0)

		// An action pressed during the failure does not throw either
		await inst.setChannel({ channel: '101', enabled: 'false' })

		// Polls inside the backoff do not call Restream at all
		const callsBefore = server.calls.length
		const logsBefore = inst.logs.length
		for (let i = 0; i < 5; i++) await inst.poll()
		assert.equal(server.calls.length, callsBefore)
		assert.equal(inst.logs.length, logsBefore)

		// Backoff over, refresh still refused -> backoff doubles
		const firstBackoff = inst._refreshBackoffMs
		inst._refreshBlockedUntil = 0
		await inst.poll()
		assert.equal(callCount('POST /oauth/token'), 2)
		assert.equal(inst._refreshBackoffMs, firstBackoff * 2)

		// Network down during refresh -> connection failure status, still no throw
		inst._refreshBlockedUntil = 0
		server.refresh = async () => ({ networkError: true })
		await inst.poll()
		assert.equal(lastStatus(inst).status, InstanceStatus.ConnectionFailure)

		// Restream accepts the refresh again -> recovers on the next poll after the backoff
		inst._refreshBlockedUntil = 0
		server.refresh = async () => ({ status: 200, data: { accessToken: NEW_TOKEN, refreshToken: NEW_REFRESH } })
		await inst.poll()
		assert.equal(lastStatus(inst).status, InstanceStatus.Ok)
		assert.equal(inst._authFailed, false)
		assert.equal(inst.config.accessToken, NEW_TOKEN)
		assert.equal(inst.savedConfigs.length, 1)
		assert.equal(inst.channels.find((c) => c.id === 101).meta.title, 'Title 101')
		assertNoSecretsLogged(inst)
	} finally {
		await inst.destroy()
	}
})

test('a failed channel on/off request is logged with its path and does not throw', async () => {
	const inst = await startModule()
	try {
		server.patchStatus = 500
		await inst.setChannel({ channel: '102', enabled: 'true' })
		assert.equal(
			count(inst, 'error', 'Bad Response from Restream API - 500 "Server error" (PATCH /user/channel/102)'),
			1,
		)

		server.patchStatus = 0
		await inst.setChannel({ channel: '102', enabled: 'true' })
		assert.equal(callCount('PATCH /user/channel/102'), 2)
		await new Promise((r) => setTimeout(r, 10)) // let the poll that setChannel starts finish
	} finally {
		await inst.destroy()
	}
})

test('error details never carry token-like strings', () => {
	const err = {
		response: { status: 400, data: { error: { message: 'bad token abcdefghijklmnopqrstuvwxyz0123456789' } } },
	}
	assert.equal(ModuleInstance.describeAxiosError(err), '400 "bad token [redacted]"')
})
