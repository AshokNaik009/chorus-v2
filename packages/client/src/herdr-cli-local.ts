/**
 * herdr's CLI commands that are not a single socket request (`HerdrCommand.local`):
 * status and the API schema, completion scripts, update channel, the foreground server,
 * named sessions, direct terminal attach and the plugin commands herdr runs locally.
 * Each lives in `herdr-local/`, ported from the herdr file it names.
 */
export { completion } from './herdr-local/completion.js'
export {
  pluginActionInvoke,
  pluginConfigDir,
  pluginInstall,
  pluginLink,
  pluginList,
  pluginPaneOpen,
  pluginUninstall,
  pluginUpdate
} from './herdr-local/plugins.js'
export { sessionAttach, sessionDataRoot, sessionDelete, sessionGroup, sessionList, sessionStop, validateSessionName } from './herdr-local/sessions.js'
export { agentManifestStatusText, apiGroup, apiSchema, channelGroup, channelSet, channelShow, server, status, update, updateAgentManifests } from './herdr-local/status.js'
export { agentAttach, terminalAttach, terminalGroup, terminalSession, terminalSessionGroup } from './herdr-local/terminal.js'
