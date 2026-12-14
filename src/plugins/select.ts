import {
  isInteractiveNode,
  type GroupNode,
  type SceneNode,
} from '../core/document/types.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';

declare module '../core/plugins/types.ts' {
  interface PaperKitCommandMap {
    'select.all': () => void;
    'select.clear': () => void;
    'select.delete': () => void;
    'select.duplicate': (offset?: {
      readonly dx: number;
      readonly dy: number;
    }) => readonly SceneNode[];
    'select.group': () => GroupNode | null;
    'select.ungroup': () => readonly SceneNode[];
  }
}

/** Registers selection, deletion, duplication, grouping, and standard shortcuts. */
export function selectPlugin(): PluginDefinition {
  return {
    id: 'paperkit.select',
    setup(ctx) {
      ctx.commands.register('select.all', () => {
        const ids = ctx.doc.state$
          .get()
          .nodes.filter(isInteractiveNode)
          .map((n) => n.id);
        ctx.doc.setSelection(ids);
      });

      ctx.commands.register('select.clear', () => {
        ctx.doc.setSelection([]);
      });

      ctx.commands.register('select.delete', () => {
        const ids = ctx.doc.state$.get().selectedIds;
        if (ids.length > 0) {
          ctx.doc.deleteNodes(ids);
        }
      });

      ctx.commands.register('select.duplicate', (offset) => {
        const ids = ctx.doc.state$.get().selectedIds;
        return ctx.doc.duplicateNodes(ids, offset);
      });

      ctx.commands.register('select.group', () => {
        const ids = ctx.doc.state$.get().selectedIds;
        return ctx.doc.groupNodes(ids);
      });

      ctx.commands.register('select.ungroup', () => {
        const doc = ctx.doc.state$.get();
        const out: SceneNode[] = [];
        for (const id of doc.selectedIds) {
          const node = doc.nodes.find((n) => n.id === id);
          if (node?.kind === 'group') {
            out.push(...ctx.doc.ungroupNode(node.id));
          }
        }
        return out;
      });

      ctx.shortcuts.register({ combo: 'mod+a', command: 'select.all' });
      ctx.shortcuts.register({ combo: 'delete', command: 'select.delete' });
      ctx.shortcuts.register({ combo: 'backspace', command: 'select.delete' });
      ctx.shortcuts.register({ combo: 'escape', command: 'select.clear' });
    },
  };
}
