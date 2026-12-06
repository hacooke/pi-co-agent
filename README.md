# pi-co-agent

Co-agent spawning and communication for Pi, with pluggable backends (currently **herdr**).

## Install

```bash
pi install npm:@hacooke/pi-co-agent
```

## Settings

```json
{
    "coAgent": {
        "backend": "herdr"
    }
}
```

## Tools (for LLMs)

| Tool               | Description                                  |
| ------------------ | -------------------------------------------- |
| `spawn_co_agent`   | Launch a new co-agent with skills and prompt |
| `message_co_agent` | Send a message to a running co-agent         |
| `close_co_agent`   | Kill a co-agent, optionally read its output  |

### spawn_co_agent params

```typescript
{
  name: string;                    // terminal name (used for tab title)
  skills: string[];                // paths or skill names (--skill)
  prompt: string;                  // initial task prompt
  directory?: string;              // working directory (default: cwd)
  allowedTools?: string[];         // --tools comma-separated
  extensions?: string[];           // -e/--extension
  model?: string;                  // --model
  thinking?: 'off'|'minimal'|...;  // --thinking
  piArgs?: string[];               // discretionary extra pi args
  backendOptions?: {
    herdr?: {
      space?: string;              // space ID or name (auto-derived if omitted)
      noParent?: boolean;          // --no-parent (default: true)
      noNotify?: boolean;          // --no-notify (default: true)
    }
  }
}
```

### message_co_agent params

```typescript
{
    backendId: string; // terminal address from spawn
    prompt: string; // message to send
}
```

### close_co_agent params

```typescript
{
  backendId: string;   // terminal address from spawn
  readContent?: boolean;  // read terminal output after kill (default: false)
}
```

## API (for other extensions)

```typescript
import {
    initCoAgentApi, // call in session_start
    spawnCoAgentTask,
    messageCoAgentTask,
    closeCoAgentTask,
} from 'pi-co-agent';

export default function (pi: ExtensionAPI) {
    pi.on('session_start', () => initCoAgentApi(pi));

    pi.registerTool({
        name: 'my_tool',
        execute: async () => {
            const result = await spawnCoAgentTask({
                name: 'reviewer',
                skills: ['path/to/skill'],
                prompt: 'Review the PR',
                directory: '/path/to/repo',
                backendOptions: { herdr: { space: 'sp123...' } },
            });
            // result.value.backendId, result.value.tab, etc.
        },
    });
}
```

## How it works (herdr backend)

1. **Spawn**: `hc run --bg --json --keep --name <name> --label herdr.space=<id> --no-parent --no-notify -- pi <args> -- <prompt>`
2. **Space**: Uses explicit `space` from config, or derives from directory by matching `space.folder` in `herdr-app ls`, or generates new `sp` + 32 hex
3. **Tab rename**: Polls `herdr-app ls` to find the tab, renames via `herdr-app do tab.rename --id <tabId> --name <kebabToSentence(name)>`
4. **Message**: `hc send <backendId> <prompt>`
5. **Close**: `hc kill <backendId>`, then optional `hc read <backendId>`

## Testing

```bash
npm run check        # format, lint, typecheck, build, unit + reliability tests; run to validate any changes
npm run soak         # real terminals + real agents; add --children=N, --restart; do not run unless requested
```

`npm run soak` spawns real co-agents, measures delivery (received/duplicates/cross-talk/latency), and with `--restart` checks that mail queued for a killed terminal still reaches its relaunched replacement. It exits non-zero only on a broken delivery invariant, not on a model that forgets to report.

## Extending with a custom backend

```typescript
import {
  CoAgentBackend,
  SpawnParams,
  CoAgentHandle,
  BackendContext,
  registerBackendClass
} from 'pi-co-agent';

class MyBackend implements CoAgentBackend {
  readonly kind = 'my-backend';
  constructor(private ctx: BackendContext) {}
  async spawn(params: SpawnParams, harnessCmd: string[]) { ... }
  async sendPrompt(handle: CoAgentHandle, prompt: string) { ... }
  async read(handle: CoAgentHandle) { ... }
  async getIdentity(handle: CoAgentHandle) { ... }
  async cancel(handle: CoAgentHandle) { ... }
}

registerBackendClass('my-backend', MyBackend);
```

Then configure: `"coAgent": { "backend": "my-backend" }`
