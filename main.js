const { InstanceBase, Regex, runEntrypoint, InstanceStatus } = require('@companion-module/base')
const UpgradeScripts = require('./upgrades')
const UpdateActions = require('./actions')
const UpdateFeedbacks = require('./feedbacks')
const UpdateVariables = require('./variables')
const async = require('async')
const axios = require('axios')
const opn = require('open')
const HttpReceiver = require('./httpListener.js')

// A channel whose meta request is refused (4xx) is skipped for this long before trying again.
const META_RETRY_MS = 30 * 60 * 1000
// Wait between failed token refreshes: starts at the first value, doubles, stops at the second.
const REFRESH_BACKOFF_START_MS = 30 * 1000
const REFRESH_BACKOFF_MAX_MS = 15 * 60 * 1000

class ModuleInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
	}

	async init(config) {
		this.config = config
		this.stat
		this.isAlreadyRefreshingToken = false

		// Token refresh state: one refresh at a time, backoff after a failure
		this._refreshPromise = null
		this._authFailed = false
		this._refreshBackoffMs = 0
		this._refreshBlockedUntil = 0

		// Channel meta state: channels whose meta request failed with a 4xx
		this._metaSkip = new Map() // channel id -> { until, status }
		this._metaWarned = new Set() // channel ids already warned about since module start
		this._lastMeta = new Map() // channel id -> last good meta

		//Base Api client
		this.api = axios.create({
			baseURL: 'https://api.restream.io/v2',
		})

		//Add Authorization header
		this.api.interceptors.request.use(
			(config) => {
				config.headers.Authorization = `Bearer ${this.config.accessToken}`
				return config
			},
			function (error) {
				return Promise.reject(error)
			},
		)

		//Handle Refresh Token
		this.api.interceptors.response.use(
			(res) => {
				return res
			},
			async (error) => {
				const originalConfig = error.config
				if (error.response && originalConfig) {
					if (error.response.status === 401 && !originalConfig._retry) {
						originalConfig._retry = true

						// Every request that gets a 401 waits on the same refresh, then retries once
						// with the new token (the request interceptor above sets the header).
						if (await this.RunRefreshFlow()) {
							return this.api.request(originalConfig)
						}
					}
				}
				return Promise.reject(error)
			},
		)

		if (this.checkConfiguration()) {
			//Check Authentication
			if (await this.checkAuthenticationStatus()) {
				this.log('info', 'Successfully connected to Restream')
				this.updateStatus(InstanceStatus.Ok)
			}
		}

		this.pollTime = this.config.pollTime ? this.config.pollTime * 1000 : 30000
		this.timedPoll = this.poll.bind(this)
		if (this.pollTime > 0) {
			this.poll_interval = setInterval(this.timedPoll, this.pollTime) //ms for poll
		}

		//Wait for a poll to complete
		await this.poll()
	}

	// When module gets deleted
	async destroy() {
		this.log('debug', 'destroy')
		clearInterval(this.poll_interval)
	}

	async configUpdated(config) {
		this.config = config
		if (!this.checkConfiguration()) {
			//Missing configuration values
			return
		}
		//Check authentication status
		if (!(await this.checkAuthenticationStatus())) {
			//Current Authentication status bad, attempt to rerun auth flow
			console.log('Authentication failed - Running auth flow')
			config.authURL = `https://api.restream.io/login?response_type=code&client_id=${config.clientID}&redirect_uri=${config.redirectURL}&state=state`
			this.saveConfig(config)

			await this.RunAuthFlow()

			//recheck authentication status
			if (!(await this.checkAuthenticationStatus())) {
				//Authentication failed
				console.log('Authentication still bad')
				return
			}
		}

		//Authentication status good
		this.log('info', 'Successfully connected to Restream')
		this.updateStatus(InstanceStatus.Ok)

		//Reset poll interval incase value changed
		clearInterval(this.poll_interval)
		this.pollTime = this.config.pollTime ? this.config.pollTime * 1000 : 30000
		if (this.pollTime > 0) {
			this.poll_interval = setInterval(this.timedPoll, this.pollTime) //ms for poll
		}

		//Manually Retrigger Poll
		await this.poll()

		//Update Actions/Feedbacks
		this.updateActions()
		this.updateFeedbacks()

		//Save Configuration
		this.saveConfig(config)
	}

	// Return config fields for web config
	getConfigFields() {
		return [
			{
				type: 'textinput',
				id: 'pollTime',
				label: 'Poll Interval (seconds)',
				width: 3,
				regex: Regex.NUMBER,
			},
			{
				type: 'textinput',
				id: 'clientID',
				label: 'Client ID',
				width: 12,
				regex: Regex.SOMETHING,
			},
			{
				type: 'textinput',
				id: 'clientSecret',
				label: 'Client Secret',
				width: 12,
				regex: Regex.SOMETHING,
			},
			{
				type: 'textinput',
				id: 'redirectURL',
				label: 'Redirect URL',
				width: 8,
				regex: Regex.SOMETHING,
			},
			{
				type: 'textinput',
				id: 'authURL',
				label: 'Authorization URL (set automatically)',
				width: 12,
			},
			{
				type: 'textinput',
				id: 'accessToken',
				label: 'Access Token',
				width: 12,
			},
			{
				type: 'textinput',
				id: 'refreshToken',
				label: 'Refresh Token',
				width: 12,
			},
		]
	}

	updateActions() {
		if (this.status != InstanceStatus.BadConfig) {
			console.log('Updating Actions')
			UpdateActions(this)
		}
	}

	updateFeedbacks() {
		if (this.status != InstanceStatus.BadConfig) {
			UpdateFeedbacks(this)
		}
	}

	updateVariables() {
		if (this.status != InstanceStatus.BadConfig) {
			UpdateVariables(this)
		}
	}

	async poll() {
		console.log('Polling APIs')
		if (this.pollInProgress) {
			console.log('Poll already in progress, skipping')
			return
		}

		if (this.status == InstanceStatus.BadConfig) {
			console.log('Bad Configuration, skipping poll')
			return
		}

		this.pollInProgress = true

		// poll() runs from a timer, so it must never reject: an unhandled rejection
		// stops the module process and Companion restarts it.
		try {
			// After a failed token refresh, wait for the backoff before calling the API again
			if (this._authFailed && !(await this.RunRefreshFlow())) {
				return
			}

			const platforms = await this.getPlatforms()
			if (Array.isArray(platforms)) this.platforms = platforms

			const channels = await this.getChannels()
			if (!Array.isArray(channels)) return
			this.channels = channels

			//Retrieve meta for each channel in parallel
			await async.each(this.channels, async (channel) => {
				channel.meta = await this.getChannelMeta(channel)
			})

			//Update Feedbacks
			this.updateFeedbacks()

			//Check Feedbacks
			this.checkFeedbacks()

			//Update Actions
			this.updateActions()

			//Update Variables
			this.updateVariables()
		} catch (error) {
			// The request helper has already logged API errors; this catches anything else
			if (!error || !error.isAxiosError) {
				this.log('error', 'Poll failed: ' + (error && error.message ? error.message : error))
			}
		} finally {
			this.pollInProgress = false
		}
	}

	//Checks that needed configuration values are present
	checkConfiguration() {
		console.log('Checking Configuration')
		if (!this.config.clientID) {
			//Missing Client ID
			this.log('error', 'Missing Client ID')
			this.updateStatus(InstanceStatus.BadConfig, 'Missing Client ID')
			return false
		}
		if (!this.config.clientSecret) {
			//Missing Client Secret
			this.log('error', 'Missing Client Secret')
			this.updateStatus(InstanceStatus.BadConfig, 'Missing Client Secret')
			return false
		}
		return true
	}

	async checkAuthenticationStatus() {
		console.log('Checking Authentication Status')
		var config = this.config
		//No refresh token or access token
		if (!config.refreshToken && !config.accessToken) {
			this.log('error', 'Missing Refresh Token and Access Token')
			this.updateStatus(InstanceStatus.BadConfig)
			return false
		}

		//If there is a refresh token, try to get access token
		if (config.refreshToken && !config.accessToken) {
			this.log('warn', 'Missing Access Token, attempting to run refresh flow')
			if (!(await this.RunRefreshFlow())) {
				//Failed to get access token
				this.log('error', 'Failed to get access token')
				// A failed refresh has already set a status and will be retried by poll();
				// BadConfig would stop polling for good, so only use it when nothing was tried.
				if (!this._authFailed) this.updateStatus(InstanceStatus.BadConfig)
				return false
			}
		}

		console.log('Making test request to restream api')
		await this.api
			.request({
				//make request to restream profile endpoint
				method: 'get',
				url: '/user/profile',
			})
			.then((response) => {
				console.log('Test request successful')
			})
			.catch((error) => {
				// InstanceStatus.Error does not exist; use a real status with a readable message.
				// If a token refresh just failed, keep the status it set.
				if (this._authFailed) return false
				const status = error && error.response ? error.response.status : undefined
				this.updateStatus(
					InstanceStatus.ConnectionFailure,
					status ? `Restream API test request failed (${status})` : 'Unable to reach Restream API',
				)
				return false
			})

		return true
	}

	async getPlatforms() {
		//TODO: Use API Wrapper?
		//Endpoint doesn't need authentication
		//But would be nice to have error handling that wrapper provides
		console.log('Getting Platforms')
		var config = {
			method: 'get',
			url: 'https://api.restream.io/v2/platform/all',
		}

		try {
			var response = await axios(config)
			return response.data
		} catch (err) {
			// Keep the platform list from the last good poll
			this.log('warn', `Could not load platform list (GET /platform/all): ${describeAxiosError(err)}`)
			return undefined
		}
	}

	async getChannels() {
		console.log('Getting Channels')
		var reqconfig = {
			method: 'get',
			url: '/user/channel/all',
		}

		const channels = await this.apiWrapper(reqconfig)
		return channels
	}

	async setChannel(options) {
		console.log('Setting Channel options:', options)
		const channelID = options.channel
		const enabled = options.enabled
		const reqconfig = {
			method: 'patch',
			url: `/user/channel/${channelID}`,
			data: {
				active: JSON.parse(enabled),
			},
		}

		// The action callback does not wait for this, so it must not reject.
		// apiWrapper has already logged the failure.
		try {
			await this.apiWrapper(reqconfig)
		} catch (error) {
			return
		}

		//Manually Poll
		this.poll()
	}

	// Returns the channel's meta, or {} / the last good meta when it cannot be read.
	// A channel whose meta request is refused with a 4xx (for example 400) is logged once,
	// then skipped on later polls and retried every META_RETRY_MS.
	async getChannelMeta(channel) {
		const channelID = channel && typeof channel === 'object' ? channel.id : channel
		const key = String(channelID)
		const path = `/user/channel-meta/${channelID}`
		const lastMeta = this._lastMeta.get(key) || {}

		const skip = this._metaSkip.get(key)
		if (skip && Date.now() < skip.until) {
			return lastMeta
		}

		try {
			const meta = await this.apiWrapper({ method: 'get', url: path }, { quiet: true })
			if (skip) {
				this._metaSkip.delete(key)
				this.log('info', `Channel meta is readable again for ${this.channelLabel(channel)} (GET ${path})`)
			}
			const good = meta && typeof meta === 'object' ? meta : {}
			this._lastMeta.set(key, good)
			return good
		} catch (err) {
			const status = err && err.response ? err.response.status : undefined
			if (status >= 400 && status < 500 && status !== 401 && status !== 429) {
				this._metaSkip.set(key, { until: Date.now() + META_RETRY_MS, status })
				if (!this._metaWarned.has(key)) {
					this._metaWarned.add(key)
					this.log(
						'warn',
						`Channel meta not available for ${this.channelLabel(channel)}: GET ${path} returned ${describeAxiosError(err)}. ` +
							`Skipping its meta, retrying every ${META_RETRY_MS / 60000} min. Channel on/off is not affected.`,
					)
				} else {
					console.log(`Channel meta still not available: GET ${path} returned ${status}`)
				}
			} else {
				// 5xx, network trouble or an auth problem: log as before and try again next poll
				this.log('error', `Bad Response from Restream API - ${describeAxiosError(err)} (GET ${path})`)
			}
			return lastMeta
		}
	}

	// "Platform (Display name)" for log lines; safe when platforms or the channel are missing
	channelLabel(channel) {
		if (!channel || typeof channel !== 'object') return `channel ${channel}`
		const platform = Array.isArray(this.platforms)
			? this.platforms.find((ptfrm) => ptfrm.id == channel.streamingPlatformId)
			: undefined
		const platformName = platform ? platform.name : `platform ${channel.streamingPlatformId}`
		return `${platformName} (${channel.displayName}) [channel ${channel.id}]`
	}

	async setChannelMeta(channelID, title) {
		const reqconfig = {
			method: 'patch',
			url: `/user/channel-meta/${channelID}`,
			data: {
				title: title,
			},
		}

		await this.apiWrapper(reqconfig)
	}

	async getStreamKey() {
		const reqconfig = {
			method: 'get',
			url: `/user/streamKey`,
		}

		const res = await this.apiWrapper(reqconfig)
		const key = res.streamKey
		return key
	}

	async RunAuthFlow() {
		const authorizationUri = `https://api.restream.io/login?response_type=code&client_id=${this.config.clientID}&redirect_uri=${this.config.redirectURL}&state=state`

		//Config for local http server to recieve code
		//TODO: Load from config?
		var CallbackServer = new HttpReceiver('localhost', 8081)
		this.config.authURL = authorizationUri
		//Send User to AuthUri and wait to recieve code

		const code = await CallbackServer.getCode(() => {
			opn(authorizationUri, { wait: false }).then((cp) => cp.unref())
		})

		//Exchange code for token
		const params = new URLSearchParams()
		params.append('grant_type', 'authorization_code')
		params.append('redirect_uri', this.config.redirectURL)
		params.append('code', code)

		const response = await axios.post('https://api.restream.io/oauth/token', params, {
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			auth: {
				username: this.config.clientID,
				password: this.config.clientSecret,
			},
		})
		if (response.status == 200) {
			//Save new values to Configuration
			this.log('info', 'Authentication Success, saving tokens')
			this.config.accessToken = response.data.accessToken
			this.config.refreshToken = response.data.refreshToken
			this.saveConfig(this.config)
		}
		// (Removed console.log(this.config): it printed the client secret and tokens.)
	}

	// Refresh the access token. Only one refresh runs at a time: every caller that arrives
	// while it runs waits for the same result. Resolves true or false; never rejects.
	RunRefreshFlow() {
		if (this._refreshPromise) {
			console.log('Already attempting to refresh Token, waiting for it')
			return this._refreshPromise
		}
		this._refreshPromise = this._doRefresh()
			.catch((err) => {
				this.log('error', 'Unknown Error while attempting to refresh token: ' + (err && err.message))
				this._refreshFailed(InstanceStatus.UnknownError, 'Token refresh failed (unknown error)')
				return false
			})
			.finally(() => {
				this._refreshPromise = null
			})
		return this._refreshPromise
	}

	async _doRefresh() {
		if (!this.config.refreshToken) {
			this.log('error', 'Missing Refresh Token')
			return false
		}
		if (!this.config.clientID) {
			this.log('error', 'Missing Client ID')
			return false
		}
		if (!this.config.clientSecret) {
			this.log('error', 'Missing Client Secret')
			return false
		}

		// After a failed refresh, wait out the backoff instead of calling Restream on every request
		if (Date.now() < this._refreshBlockedUntil) {
			return false
		}

		console.log('Fetching new access Token')
		const params = new URLSearchParams()
		params.append('grant_type', 'refresh_token')
		params.append('refresh_token', this.config.refreshToken)

		let response
		try {
			response = await axios.post('https://api.restream.io/oauth/token', params, {
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				auth: {
					username: this.config.clientID,
					password: this.config.clientSecret,
				},
			})
		} catch (err) {
			if (err && err.response) {
				// Restream refused the refresh (400/401 usually means the refresh token or client
				// credentials are no longer valid). Keep the stored tokens, so a temporary fault on
				// Restream's side does not wipe the setup, and keep retrying with backoff.
				this.log(
					'error',
					`Token refresh refused by Restream (POST /oauth/token): ${describeAxiosError(err)}. ` +
						'If this continues, re-authorise the connection.',
				)
				this._refreshFailed(
					InstanceStatus.AuthenticationFailure,
					`Token refresh refused (${err.response.status}); retrying. Re-authorise if it continues.`,
				)
			} else if (err && err.request) {
				this.log('error', 'Unable to connect to Restream API to refresh token')
				this._refreshFailed(InstanceStatus.ConnectionFailure, 'Unable to connect to Restream API')
			} else {
				this.log('error', 'Unknown Error while attempting to refresh token: ' + (err && err.message))
				this._refreshFailed(InstanceStatus.UnknownError, 'Token refresh failed (unknown error)')
			}
			return false
		}

		const data = response && response.data
		if (!data || !data.accessToken) {
			this.log('error', `Unable to refresh token: unexpected response from Restream (${response && response.status})`)
			this._refreshFailed(InstanceStatus.UnknownError, 'Token refresh returned no access token')
			return false
		}

		this.log('info', 'Refresh Token Success, saving tokens')
		this.config.accessToken = data.accessToken
		if (data.refreshToken) this.config.refreshToken = data.refreshToken
		this.saveConfig(this.config)

		// The request interceptor reads this.config.accessToken on every request, so there is
		// no header to update here. (v0.1.1 wrote to this.api.headers, which does not exist on
		// an axios instance; that TypeError restarted the module every hour.)
		this._authFailed = false
		this._refreshBackoffMs = 0
		this._refreshBlockedUntil = 0
		this.updateStatus(InstanceStatus.Ok)
		return true
	}

	_refreshFailed(status, message) {
		this._authFailed = true
		this._refreshBackoffMs = this._refreshBackoffMs
			? Math.min(this._refreshBackoffMs * 2, REFRESH_BACKOFF_MAX_MS)
			: REFRESH_BACKOFF_START_MS
		this._refreshBlockedUntil = Date.now() + this._refreshBackoffMs
		this.log('warn', `Next token refresh attempt in ${Math.round(this._refreshBackoffMs / 1000)} s`)
		this.updateStatus(status, message)
	}

	// Make a request to the Restream API and return the response body.
	// On failure it logs one line naming the status and path (never headers or tokens)
	// and throws, so callers can decide what to do. { quiet: true } skips the log line.
	async apiWrapper(reqconfig, options = {}) {
		try {
			const response = await this.api.request(reqconfig)
			return response.data
		} catch (err) {
			if (!options.quiet) {
				const where = `${String(reqconfig.method || 'get').toUpperCase()} ${reqconfig.url}`
				if (err && err.response) {
					// The client was given an error response (5xx, 4xx)
					this.log('error', `Bad Response from Restream API - ${describeAxiosError(err)} (${where})`)
				} else if (err && err.request) {
					this.log('error', `Error connecting to restream API (${where})`)
				} else {
					this.log('error', `Unknown Error (${where}): ${err && err.message}`)
				}
			}
			throw err
		}
	}

	updateStatus(status, message) {
		this.status = status
		super.updateStatus(status, message)
	}
}

// "400" plus Restream's short error message, if it sent one. Never includes headers or tokens.
function describeAxiosError(err) {
	if (!err) return 'unknown error'
	if (!err.response) return err.code || err.message || 'no response'
	const body = err.response.data
	let detail = ''
	if (body && typeof body === 'object') {
		const e = body.error && typeof body.error === 'object' ? body.error : body
		detail = e.message || e.error_description || e.name || ''
		if (typeof detail !== 'string') detail = ''
	}
	// Collapse whitespace, blank out anything that looks like a token, keep it short
	detail = detail
		.replace(/\s+/g, ' ')
		.replace(/[A-Za-z0-9._~+/=-]{24,}/g, '[redacted]')
		.slice(0, 120)
	return detail ? `${err.response.status} "${detail}"` : `${err.response.status}`
}

module.exports = ModuleInstance
module.exports.describeAxiosError = describeAxiosError

// Tests load this file without Companion; they set this variable so the module does not start.
if (!process.env.RESTREAM_MODULE_TEST) {
	runEntrypoint(ModuleInstance, UpgradeScripts)
}
