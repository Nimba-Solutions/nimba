import { Option, type Command } from 'commander'
import { projectClients } from '@db-lyon/flowkit/clients'

export function mcpCommand(program: Command) {
  program.command('mcp').description('Serve this project to an AI agent over MCP, on standard input and output.')
    .addOption(new Option('--client <client>', 'client configured by nimba init').choices(Object.keys(projectClients)))
    .addOption(new Option('--access <mode>', 'restrict tools to observation and planning').choices(['plan', 'owner']))
    .action(async ({ access }: { access?: 'plan' | 'owner' }) => {
      const { serveMcp } = await import('../mcp.js')
      await serveMcp(access)
    })
}
