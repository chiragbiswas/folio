import { unread } from "../../src/opencode/unread.mjs"
import { promptHooks, registerPromptHooks } from "../../src/opencode/prompts.mjs"
import { registerTeam } from "../../src/opencode/stream.mjs"

const description = "Find gaps in this session's OpenCode read results for a file. Use before rereading to select a smaller range. Returns line numbers and suggested read offsets, without file contents."
const fileDescription = "Absolute path or path relative to the current project directory"
const offsetDescription = "First line to check, starting at 1"
const limitDescription = "Maximum number of lines to check. Defaults to the rest of the file"

export default {
  id: "folio",
  async setup(ctx) {
    await registerPromptHooks(ctx, process.env.FOLIO_PROMPT_DIR, process.env.FOLIO_DEDUP === "1")
    const closeTeam = await registerTeam(ctx, process.env.FOLIO_REDIS_SOCKET, process.env.FOLIO_AGENT_NAME)
    await ctx.tool.transform(editor => editor.add({
      name: "folio_unread",
      description,
      options: { codemode: false },
      input: {
        type: "object",
        properties: {
          filePath: { type: "string", minLength: 1, description: fileDescription },
          offset: { type: "integer", minimum: 1, description: offsetDescription },
          limit: { type: "integer", minimum: 1, description: limitDescription },
        },
        required: ["filePath"],
        additionalProperties: false,
      },
      async execute(args, call) {
        const content = await unread(ctx, args, {
          sessionID: call.sessionID,
          messageID: call.messageID,
          callID: call.id,
          directory: ctx.location.directory,
          worktree: ctx.location.project.directory,
          abort: call.signal,
          ask: ({ patterns }) => ctx.permission.assert({
            action: "read",
            resources: patterns,
            sessionID: call.sessionID,
            agent: call.agent,
            source: { type: "tool", messageID: call.messageID, id: call.id },
          }),
        })
        return { content }
      },
    }))
    return closeTeam
  },

  // OpenCode 1.x loads server() and supplies its own SDK in .opencode.
  async server({ client }) {
    const { tool } = await import("@opencode-ai/plugin")
    return {
      ...promptHooks(process.env.FOLIO_PROMPT_DIR),
      tool: {
        folio_unread: tool({
          description,
          args: {
            filePath: tool.schema.string().min(1).describe(fileDescription),
            offset: tool.schema.number().int().positive().optional().describe(offsetDescription),
            limit: tool.schema.number().int().positive().optional().describe(limitDescription),
          },
          execute: (args, ctx) => unread(client, args, ctx),
        }),
      },
    }
  },
}
