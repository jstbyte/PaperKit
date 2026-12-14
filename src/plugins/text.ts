import {
  createDefaultTextNode,
  type DropShadowStyle,
  type Paint,
  type StrokeStyle,
  type TextNode,
} from '../core/document/types.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import { layoutTextLines } from '../core/render/text-layout.ts';

/** Options for `'text.create'`. */
export interface CreateTextOptions {
  readonly text?: string;
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly fontFamily?: string;
  readonly fontSize?: number;
  readonly fontWeight?: 'normal' | 'bold' | number;
  readonly fontStyle?: 'normal' | 'italic';
  readonly lineHeight?: number;
  readonly letterSpacing?: number;
  readonly align?: 'left' | 'center' | 'right';
  readonly fill?: Paint | null;
  readonly stroke?: StrokeStyle | null;
  readonly shadow?: DropShadowStyle | null;
  readonly autoHeight?: boolean;
}

/** Partial style patch for `'text.setStyle'`. */
export type UpdateTextStyleOptions = Partial<
  Pick<
    TextNode,
    | 'fontFamily'
    | 'fontSize'
    | 'fontWeight'
    | 'fontStyle'
    | 'lineHeight'
    | 'letterSpacing'
    | 'align'
    | 'fill'
    | 'stroke'
    | 'shadow'
    | 'autoHeight'
  >
>;

declare module 'paperkit/core' {
  interface PaperKitCommandMap {
    'text.create': (options?: CreateTextOptions) => TextNode;
    'text.setText': (id: string, text: string) => void;
    'text.setStyle': (id: string, style: UpdateTextStyleOptions) => void;
  }
}

/**
 * Registers `'text.create'`, `'text.setText'`, and `'text.setStyle'` commands
 * for authoring wrapped, styled `TextNode` layers in canonical document pixels.
 */
export function textPlugin(): PluginDefinition {
  return {
    id: 'paperkit.text',
    setup(ctx) {
      ctx.commands.register('text.create', (opts = {}) => {
        const node = createDefaultTextNode(opts.text ?? 'Text', {
          x: opts.x ?? 0,
          y: opts.y ?? 0,
          width: Math.max(1, opts.width ?? 400),
          ...(opts.height !== undefined ? { height: Math.max(1, opts.height) } : {}),
          fontFamily: opts.fontFamily,
          fontSize: opts.fontSize,
          fontWeight: opts.fontWeight,
          fontStyle: opts.fontStyle,
          lineHeight: opts.lineHeight,
          letterSpacing: opts.letterSpacing,
          align: opts.align,
          fill: opts.fill,
          stroke: opts.stroke,
          shadow: opts.shadow,
          autoHeight: opts.autoHeight,
        });
        const finalNode = node.autoHeight
          ? { ...node, height: Math.max(1, layoutTextLines(node).contentHeightPx) }
          : node;
        ctx.doc.addNodes([finalNode]);
        return finalNode;
      });

      ctx.commands.register('text.setText', (id, text) => {
        ctx.doc.updateNode(id, (n) => {
          if (n.kind !== 'text') return n;
          const next: TextNode = { ...(n as TextNode), text };
          return next.autoHeight
            ? { ...next, height: Math.max(1, layoutTextLines(next).contentHeightPx) }
            : next;
        });
      });

      ctx.commands.register('text.setStyle', (id, style) => {
        ctx.doc.updateNode(id, (n) => {
          if (n.kind !== 'text') return n;
          const cur = n as TextNode;
          const next: TextNode = {
            ...cur,
            ...(style.fontFamily !== undefined ? { fontFamily: style.fontFamily } : {}),
            ...(style.fontSize !== undefined ? { fontSize: Math.max(1, style.fontSize) } : {}),
            ...(style.fontWeight !== undefined ? { fontWeight: style.fontWeight } : {}),
            ...(style.fontStyle !== undefined ? { fontStyle: style.fontStyle } : {}),
            ...(style.lineHeight !== undefined
              ? { lineHeight: Math.max(0.5, style.lineHeight) }
              : {}),
            ...(style.letterSpacing !== undefined
              ? { letterSpacing: style.letterSpacing }
              : {}),
            ...(style.align !== undefined ? { align: style.align } : {}),
            ...(style.fill !== undefined ? { fill: style.fill } : {}),
            ...(style.stroke !== undefined ? { stroke: style.stroke } : {}),
            ...(style.shadow !== undefined ? { shadow: style.shadow } : {}),
            ...(style.autoHeight !== undefined ? { autoHeight: style.autoHeight } : {}),
          };
          return next.autoHeight
            ? { ...next, height: Math.max(1, layoutTextLines(next).contentHeightPx) }
            : next;
        });
      });
    },
  };
}
