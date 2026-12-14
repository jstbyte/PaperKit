import type {
  BlendMode,
  GroupNode,
  PageSurface,
  Paint,
  PathNode,
  SceneNode,
  ShapeNode,
  StrokeStyle,
  TextNode,
} from '../core/document/types.ts';

function scaleGroupChildren(
  group: GroupNode,
  sx: number,
  sy: number,
): GroupNode['children'] {
  return group.children.map((child) => ({
    ...child,
    x: child.x * sx,
    y: child.y * sy,
    width: Math.max(1, child.width * sx),
    height: Math.max(1, child.height * sy),
    ...(child.kind === 'group' && 'children' in child
      ? { children: scaleGroupChildren(child as GroupNode, sx, sy) }
      : {}),
  }));
}
import type { PluginDefinition } from '../core/plugins/types.ts';

declare module 'paperkit/core' {
  interface PaperKitCommandMap {
    'node.resize': (id: string, width: number, height: number) => void;
    'node.setStroke': (id: string, stroke: StrokeStyle | null) => void;
    'node.setFill': (id: string, fill: Paint | null) => void;
    'node.setOpacity': (id: string, opacity: number) => void;
    'node.setBlendMode': (id: string, blendMode: BlendMode) => void;
    'node.reorder': (id: string, toIndex: number) => void;
    'page.setDpi': (dpi: number) => void;
    'page.add': (overrides?: Partial<PageSurface>) => PageSurface;
    'page.resize': (pageId: string, width: number, height: number) => void;
    'page.setMargin': (pageId: string, margin: number) => void;
  }
}

/** Registers node property mutation and page geometry/DPI commands. */
export function transformPlugin(): PluginDefinition {
  return {
    id: 'paperkit.transform',
    setup(ctx) {
      ctx.commands.register('node.resize', (id, width, height) => {
        ctx.doc.updateNode(id, (n) => {
          const nextW = Math.max(1, width);
          const nextH = Math.max(1, height);
          const resized: SceneNode = { ...n, width: nextW, height: nextH };
          if (n.kind === 'group' && 'children' in n) {
            const grp = n as GroupNode;
            const sx = nextW / Math.max(1, grp.width);
            const sy = nextH / Math.max(1, grp.height);
            return {
              ...resized,
              children: scaleGroupChildren(grp, sx, sy),
            } as GroupNode;
          }
          return resized;
        });
      });

      ctx.commands.register('node.setStroke', (id, stroke) => {
        ctx.doc.updateNode(id, (n) => ({ ...n, stroke }));
      });

      ctx.commands.register('node.setFill', (id, fill) => {
        ctx.doc.updateNode(id, (n) => {
          if (n.kind === 'path') {
            return { ...(n as PathNode), fill };
          }
          if (n.kind === 'shape') {
            return { ...(n as ShapeNode), fill };
          }
          if (n.kind === 'text') {
            return { ...(n as TextNode), fill };
          }
          return n;
        });
      });

      ctx.commands.register('node.setOpacity', (id, opacity) => {
        const clamped = Math.min(1, Math.max(0, opacity));
        ctx.doc.updateNode(id, (n) => ({ ...n, opacity: clamped }));
      });

      ctx.commands.register('node.setBlendMode', (id, blendMode) => {
        ctx.doc.updateNode(id, (n) => ({ ...n, blendMode }));
      });

      ctx.commands.register('node.reorder', (id, toIndex) => {
        ctx.doc.reorderNode(id, toIndex);
      });

      ctx.commands.register('page.setDpi', (dpi) => {
        ctx.doc.setDpi(dpi);
      });

      ctx.commands.register('page.add', (overrides) => ctx.doc.addPage(overrides));

      ctx.commands.register('page.resize', (pageId, width, height) => {
        ctx.doc.updatePage(pageId, (p) => ({
          ...p,
          width: Math.max(1, width),
          height: Math.max(1, height),
        }));
      });

      ctx.commands.register('page.setMargin', (pageId, margin) => {
        ctx.doc.updatePage(pageId, (p) => ({
          ...p,
          margin: Math.max(0, margin),
        }));
      });
    },
  };
}
