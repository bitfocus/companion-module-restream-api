module.exports = async function (self) {
	self.setActionDefinitions({
		ChangeChannelState: {
			name: 'Change Channel State',
			options: [
				{
					id: 'channel',
					type: 'dropdown',
					label: 'Channel',
					choices: (self.channels || []).map((chan) => ({
						id: chan.id.toString(),
						label: `${platformName(self, chan)} (${chan.displayName})`,
					})),
				},
				{
					id: 'enabled',
					type: 'dropdown',
					label: 'Enabled',
					choices: [
						{ id: 'true', label: 'Yes' },
						{ id: 'false', label: 'No' },
					],
					default: 'true',
				},
			],
			callback: async (event) => {
				self.setChannel(event.options)
			},
		},
	})
}

// Platform name for a channel; does not throw if the platform list is missing or out of date
function platformName(self, chan) {
	const platform = (self.platforms || []).find((ptfrm) => ptfrm.id == chan.streamingPlatformId)
	return platform ? platform.name : `Platform ${chan.streamingPlatformId}`
}
