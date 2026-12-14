import type { PluginDefinition } from '../core/plugins/types.ts';

declare module '../core/plugins/types.ts' {
  interface PaperKitCommandMap {
    'history.undo': () => boolean;
    'history.redo': () => boolean;
  }
}

/** Registers `history.undo` / `history.redo` commands and standard keyboard shortcuts. */
export function historyPlugin(): PluginDefinition {
  return {
    id: 'paperkit.history',
    setup(ctx) {
      ctx.commands.register('history.undo', () => ctx.doc.undo());
      ctx.commands.register('history.redo', () => ctx.doc.redo());

      ctx.shortcuts.register({ combo: 'mod+z', command: 'history.undo' });
      ctx.shortcuts.register({ combo: 'mod+shift+z', command: 'history.redo' });
      ctx.shortcuts.register({ combo: 'mod+y', command: 'history.redo' });
    },
  };
}
