// The spawn fields shared by the MCP spawn tool and the WebSocket spawn message; `tl spawn` maps its flags onto the same keys.
import { z } from 'zod';
import { EFFORTS, HARNESSES, ISOLATIONS, NODE_KINDS, PROFILES, ROLES, type Harness, type NodeKind } from '../shared/protocol.js';
import { ITEM_ERROR, validItem } from './agora.js';

const id = z.string().min(1);

export const SPAWN_FIELDS = {
  kind: z.enum(NODE_KINDS), harness: z.enum(HARNESSES).optional(), title: z.string().min(1), cwd: z.string().min(1), prompt: z.string().optional(),
  model: z.string().optional(), effort: z.enum(EFFORTS).optional(), role: z.enum(ROLES).optional(), profile: z.enum(PROFILES).optional(), isolation: z.enum(ISOLATIONS).optional(), base: z.string().min(1).optional(),
  preset: z.string().min(1).optional(), after: z.array(id).optional(), afterSuccess: z.array(id).optional(), now: z.boolean().optional(), fork: id.optional(),
  account: z.string().min(1).optional(),
  capUsd: z.number().positive().optional()
    .describe('Spend cap in USD for the new node, lowered to limits.nodeCapUsd and to its tree\'s remaining budget. At the cap Tiller holds its messages and refuses its spawns until the human raises it.'),
  item: z.string().refine(validItem, ITEM_ERROR).optional()
    .describe("Agora bus item this worker works on (e.g. \"SymmakOS/agora#424\"); Tiller claims it for the worker's session once that session is on the bus, and releases it when the node is closed. Claude workers only; ignored when Agora is not available."),
};

/** `tl spawn`'s kind when `--kind` is omitted: a non-Claude `--harness` means an agent node, anything else stays unset (legacy default). */
export const spawnKind = (kind: NodeKind | undefined, harness: Harness | undefined): NodeKind | undefined =>
  kind ?? (harness && harness !== 'claude' ? 'agent' : undefined);
