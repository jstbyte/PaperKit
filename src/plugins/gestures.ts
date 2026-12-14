import {
  computeNodesBounds,
  getInteractiveSelectedNodes,
  isInteractiveNode,
  type DocumentState,
  type GroupNode,
  type SceneNode,
} from '../core/document/types.ts';
import {
  doesMarqueeIntersectNode,
  hitTestNodes,
  type HandleKind,
} from '../core/input/hit-test.ts';
import type { PointerInputEvent } from '../core/input/interaction-host.ts';
import type { PluginDefinition } from '../core/plugins/types.ts';
import { snapAngle, type Point2D, type Rect2D } from '../utils/geo.ts';
import { composeNodeMatrix, transformPoint } from '../utils/matrix.ts';

declare module 'paperkit/core' {
  interface PaperKitCommandMap {
    'gestures.pointerDown': (e: PointerInputEvent) => void;
    'gestures.pointerMove': (e: PointerInputEvent) => void;
    'gestures.pointerUp': (e: PointerInputEvent) => void;
  }
}

/** Options for `gesturesPlugin`. */
export interface GesturesPluginOptions {
  readonly target?: EventTarget;
  readonly staggerMs?: number;
}

type ActiveGesture =
  | {
      readonly kind: 'marquee';
      readonly startPt: Point2D;
      readonly additive: boolean;
      readonly initialSelection: readonly string[];
    }
  | {
      readonly kind: 'drag';
      readonly startPt: Point2D;
      readonly startSnapshot: DocumentState;
      readonly initialNodes: readonly SceneNode[];
      readonly initialBounds: Rect2D;
      lastPt: Point2D;
      lastBounds: Rect2D;
      duplicated: boolean;
      moved: boolean;
    }
  | {
      readonly kind: 'resize';
      readonly handle: HandleKind;
      readonly startPt: Point2D;
      readonly startSnapshot: DocumentState;
      readonly initialNodes: readonly SceneNode[];
      readonly initialBounds: Rect2D;
      moved: boolean;
    }
  | {
      readonly kind: 'rotate';
      readonly startAngleDeg: number;
      readonly center: Point2D;
      readonly startSnapshot: DocumentState;
      readonly initialNodes: readonly SceneNode[];
      moved: boolean;
    }
  | {
      readonly kind: 'pinch';
      readonly startDist: number;
      readonly startAngle: number;
      readonly startMid: Point2D;
      readonly startSnapshot: DocumentState;
      readonly initialNodes: readonly SceneNode[];
      moved: boolean;
    }
  | {
      readonly kind: 'viewport-pinch';
    };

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

function handleAngleDeg(handle: HandleKind, nodeRotDeg: number): number {
  const base: Record<HandleKind, number> = {
    e: 0,
    se: 45,
    s: 90,
    sw: 135,
    w: 180,
    nw: 225,
    n: 270,
    ne: 315,
  };
  return (base[handle] + nodeRotDeg) % 360;
}

/**
 * Generalized pointer & touch gesture engine supporting marquee selection,
 * drag (`Shift` axis-lock, `Alt` duplicate, `SnapProvider`), edge/corner resize,
 * mouse outer-corner rotation, group transforms, and 2-finger pinch with 500ms stagger.
 */
export function gesturesPlugin(
  options: GesturesPluginOptions = {},
): PluginDefinition {
  const staggerMs = options.staggerMs ?? 500;

  return {
    id: 'paperkit.gestures',
    setup(ctx) {
      let active: ActiveGesture | null = null;
      const touchPts = new Map<number, Point2D>();
      let staggerBlocked = false;
      let staggerTimer: ReturnType<typeof setTimeout> | null = null;

      const clearStagger = (): void => {
        if (staggerTimer !== null) {
          clearTimeout(staggerTimer);
          staggerTimer = null;
        }
        staggerBlocked = false;
      };

      const startStagger = (): void => {
        if (staggerTimer !== null) clearTimeout(staggerTimer);
        staggerBlocked = true;
        staggerTimer = setTimeout(() => {
          staggerTimer = null;
          staggerBlocked = false;
        }, staggerMs);
      };

      ctx.track(clearStagger);
      ctx.track(() => {
        ctx.interaction.setNodePinchActive(false);
        ctx.interaction.setTouchNodeGestureActive(false);
      });

      const syncTouchFlags = (g: ActiveGesture | null): void => {
        ctx.interaction.setNodePinchActive(g?.kind === 'pinch');
        ctx.interaction.setTouchNodeGestureActive(
          g !== null && g.kind !== 'marquee' && g.kind !== 'viewport-pinch',
        );
      };

      const capabilityPolicy = (node: SceneNode, state?: DocumentState) =>
        ctx.interaction.getNodeCapabilities(node, ctx.nodes, state ?? ctx.doc.state$.get());

      const finishGesture = (dropPt?: Point2D, allowDrop: boolean = true): void => {
        if (!active) return;
        if (active.kind === 'viewport-pinch') {
          active = null;
          syncTouchFlags(null);
          ctx.interaction.setCursor('default');
          return;
        }
        if (active.kind === 'marquee') {
          ctx.interaction.setMarqueeRect(null);
        } else {
          if (allowDrop && active.kind === 'drag' && active.moved) {
            ctx.interaction.dropNodeAt(
              {
                kind: 'nodes',
                nodeIds: active.initialNodes.map((n) => n.id),
                bounds: active.lastBounds,
              },
              dropPt ?? active.lastPt,
            );
          }
          ctx.interaction.clearDragHover();
          if (ctx.commands.has('snap.clearGuides')) {
            ctx.commands.execute('snap.clearGuides');
          }
          if (active.moved) {
            ctx.doc.commitSnapshot(active.startSnapshot);
          }
        }
        active = null;
        syncTouchFlags(null);
        ctx.interaction.setCursor('default');
      };

      const onPointerDown = (e: PointerInputEvent): void => {
        const activeModeId = ctx.interaction.activeMode$.get();
        if (activeModeId !== null) {
          ctx.interaction.getMode(activeModeId)?.onPointerDown?.(e);
          return;
        }

        if (e.pointerType === 'touch') {
          touchPts.set(e.pointerId, e.canvasPt);
          if (touchPts.size === 2) {
            if (active?.kind === 'marquee') {
              ctx.interaction.setMarqueeRect(null);
            } else if (active && active.kind === 'drag' && active.moved) {
              ctx.doc.commitSnapshot(active.startSnapshot);
              ctx.interaction.clearDragHover();
            }
            active = null;
            syncTouchFlags(null);
            clearStagger();

            const pts = Array.from(touchPts.values());
            const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
            const doc = ctx.doc.state$.get();
            let selected = getInteractiveSelectedNodes(doc);
            if (selected.length === 0) {
              const hit = hitTestNodes(
                doc.nodes,
                [],
                mid,
                ctx.viewport.zoom,
                { allowRotate: false, allowResize: false, capabilityPolicy: (n) => capabilityPolicy(n, doc) },
                ctx.nodes,
              );
              if (hit.kind === 'body') {
                ctx.doc.setSelection([hit.nodeId]);
                selected = getInteractiveSelectedNodes(ctx.doc.state$.get());
              }
            }
            const pinchTargets = selected.filter(
              (n) => capabilityPolicy(n, doc).canPinch,
            );
            if (pinchTargets.length > 0 && pinchTargets.length === selected.length) {
              active = {
                kind: 'pinch',
                startDist: Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
                startAngle: Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x),
                startMid: mid,
                startSnapshot: ctx.doc.state$.get(),
                initialNodes: pinchTargets,
                moved: false,
              };
            } else {
              active = { kind: 'viewport-pinch' };
            }
            syncTouchFlags(active);
            return;
          }
          if (staggerBlocked) return;
        }

        const doc = ctx.doc.state$.get();
        const hit = hitTestNodes(
          doc.nodes,
          doc.selectedIds,
          e.canvasPt,
          ctx.viewport.zoom,
          {
            allowRotate: e.pointerType === 'mouse',
            capabilityPolicy: (n) => capabilityPolicy(n, doc),
          },
          ctx.nodes,
        );

        if (hit.kind === 'none') {
          if (e.pointerType === 'touch' && ctx.interaction.isTouchOneFingerPanActive) {
            return;
          }
          const initialSelection = e.shiftKey ? doc.selectedIds : [];
          if (!e.shiftKey) ctx.doc.setSelection([]);
          active = {
            kind: 'marquee',
            startPt: e.canvasPt,
            additive: e.shiftKey,
            initialSelection,
          };
          syncTouchFlags(active);
          ctx.interaction.setMarqueeRect({
            x: e.canvasPt.x,
            y: e.canvasPt.y,
            width: 0,
            height: 0,
          });
          return;
        }

        if (hit.kind === 'handle') {
          const targets = getInteractiveSelectedNodes(doc);
          const bounds = computeNodesBounds(targets);
          if (
            !bounds ||
            targets.length === 0 ||
            !targets.every((n) => capabilityPolicy(n, doc).canResize)
          ) {
            return;
          }
          active = {
            kind: 'resize',
            handle: hit.handle,
            startPt: e.canvasPt,
            startSnapshot: doc,
            initialNodes: targets,
            initialBounds: bounds,
            moved: false,
          };
          syncTouchFlags(active);
          return;
        }

        if (hit.kind === 'rotate') {
          const targets = getInteractiveSelectedNodes(doc);
          const bounds = computeNodesBounds(targets);
          if (
            !bounds ||
            targets.length === 0 ||
            !targets.every((n) => capabilityPolicy(n, doc).canRotate)
          ) {
            return;
          }
          const center = {
            x: bounds.x + bounds.width / 2,
            y: bounds.y + bounds.height / 2,
          };
          const startAngleDeg =
            (Math.atan2(e.canvasPt.y - center.y, e.canvasPt.x - center.x) * 180) /
            Math.PI;
          active = {
            kind: 'rotate',
            startAngleDeg,
            center,
            startSnapshot: doc,
            initialNodes: targets,
            moved: false,
          };
          syncTouchFlags(active);
          return;
        }

        // Body hit
        const alreadySelected = doc.selectedIds.includes(hit.nodeId);
        if (e.shiftKey) {
          const next = alreadySelected
            ? doc.selectedIds.filter((id) => id !== hit.nodeId)
            : [...doc.selectedIds, hit.nodeId];
          ctx.doc.setSelection(next);
        } else if (!alreadySelected) {
          ctx.doc.setSelection([hit.nodeId]);
        }

        const updatedDoc = ctx.doc.state$.get();
        const targets = getInteractiveSelectedNodes(updatedDoc).filter(
          (n) => capabilityPolicy(n, updatedDoc).canDrag,
        );
        const bounds = computeNodesBounds(targets);
        if (!bounds || targets.length === 0) return;

        active = {
          kind: 'drag',
          startPt: e.canvasPt,
          startSnapshot: updatedDoc,
          initialNodes: targets,
          initialBounds: bounds,
          lastPt: e.canvasPt,
          lastBounds: bounds,
          duplicated: false,
          moved: false,
        };
        syncTouchFlags(active);
        ctx.interaction.setCursor(e.altKey ? 'copy' : 'move');
      };

      const onPointerMove = (e: PointerInputEvent): void => {
        const activeModeId = ctx.interaction.activeMode$.get();
        if (activeModeId !== null) {
          ctx.interaction.getMode(activeModeId)?.onPointerMove?.(e);
          return;
        }

        if (e.pointerType === 'touch' && touchPts.has(e.pointerId)) {
          touchPts.set(e.pointerId, e.canvasPt);
          if (active?.kind === 'viewport-pinch') {
            return;
          }
          if (active?.kind === 'pinch' && touchPts.size === 2) {
            const pinch = active;
            const pts = Array.from(touchPts.values());
            const curDist = Math.max(1, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
            const curAngle = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
            const curMid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
            const scale = curDist / pinch.startDist;
            const dAngleDeg = ((curAngle - pinch.startAngle) * 180) / Math.PI;

            const byId = new Map(pinch.initialNodes.map((n) => [n.id, n]));
            ctx.doc.updateNodes(
              pinch.initialNodes.map((n) => n.id),
              (node) => {
                const orig = byId.get(node.id);
                if (!orig) return node;
                const ocx = orig.x + orig.width / 2 - pinch.startMid.x;
                const ocy = orig.y + orig.height / 2 - pinch.startMid.y;
                const rad = (dAngleDeg * Math.PI) / 180;
                const rcx = ocx * Math.cos(rad) - ocy * Math.sin(rad);
                const rcy = ocx * Math.sin(rad) + ocy * Math.cos(rad);
                const newW = Math.max(1, orig.width * scale);
                const newH = Math.max(1, orig.height * scale);
                const newCx = curMid.x + rcx * scale;
                const newCy = curMid.y + rcy * scale;
                const next: SceneNode = {
                  ...orig,
                  x: newCx - newW / 2,
                  y: newCy - newH / 2,
                  width: newW,
                  height: newH,
                  rotationDeg: orig.rotationDeg + dAngleDeg,
                };
                if (orig.kind === 'group' && 'children' in orig) {
                  return {
                    ...next,
                    children: scaleGroupChildren(orig as GroupNode, scale, scale),
                  } as GroupNode;
                }
                return next;
              },
              false,
            );
            active.moved = true;
            return;
          }
          if (staggerBlocked) return;
        }

        if (!active) {
          // Hover cursor feedback
          const doc = ctx.doc.state$.get();
          const hit = hitTestNodes(
            doc.nodes,
            doc.selectedIds,
            e.canvasPt,
            ctx.viewport.zoom,
            {
              allowRotate: e.pointerType === 'mouse',
              capabilityPolicy: (n) => capabilityPolicy(n, doc),
            },
            ctx.nodes,
          );
          if (hit.kind === 'none') {
            ctx.interaction.setCursor('default');
          } else if (hit.kind === 'body') {
            const hitNode = doc.nodes.find((n) => n.id === hit.nodeId);
            const canDrag = hitNode ? capabilityPolicy(hitNode, doc).canDrag : true;
            ctx.interaction.setCursor(canDrag ? 'move' : 'default');
          } else if (hit.kind === 'rotate') {
            ctx.interaction.setCursor({ kind: 'rotate', corner: hit.corner });
          } else {
            const node = hit.nodeId
              ? doc.nodes.find((n) => n.id === hit.nodeId)
              : undefined;
            ctx.interaction.setCursor({
              kind: 'resize',
              angleDeg: handleAngleDeg(hit.handle, node?.rotationDeg ?? 0),
            });
          }
          return;
        }

        if (active.kind === 'marquee') {
          const x = Math.min(active.startPt.x, e.canvasPt.x);
          const y = Math.min(active.startPt.y, e.canvasPt.y);
          const width = Math.abs(e.canvasPt.x - active.startPt.x);
          const height = Math.abs(e.canvasPt.y - active.startPt.y);
          const rect = { x, y, width, height };
          ctx.interaction.setMarqueeRect(rect);

          const doc = ctx.doc.state$.get();
          const hits = doc.nodes
            .filter((n) => isInteractiveNode(n) && doesMarqueeIntersectNode(rect, n))
            .map((n) => n.id);
          const merged = active.additive
            ? Array.from(new Set([...active.initialSelection, ...hits]))
            : hits;
          ctx.doc.setSelection(merged);
          return;
        }

        if (active.kind === 'drag') {
          let dx = e.canvasPt.x - active.startPt.x;
          let dy = e.canvasPt.y - active.startPt.y;

          if (e.altKey && !active.duplicated && Math.hypot(dx, dy) > 2) {
            const dupes = ctx.doc.duplicateNodes(
              active.initialNodes.map((n) => n.id),
              { dx: 0, dy: 0 },
              false,
            );
            if (dupes.length > 0) {
              active = {
                ...active,
                initialNodes: dupes,
                duplicated: true,
                moved: true,
              };
            }
          }

          if (e.shiftKey) {
            if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
            else dx = 0;
          }

          const movingBounds: Rect2D = {
            x: active.initialBounds.x + dx,
            y: active.initialBounds.y + dy,
            width: active.initialBounds.width,
            height: active.initialBounds.height,
          };
          const exclude = new Set(active.initialNodes.map((n) => n.id));
          const snap = ctx.interaction.runSnapProviders(
            movingBounds,
            ctx.doc.state$.get(),
            exclude,
          );
          dx += snap.dx;
          dy += snap.dy;

          const byId = new Map(active.initialNodes.map((n) => [n.id, n]));
          ctx.doc.updateNodes(
            active.initialNodes.map((n) => n.id),
            (node) => {
              const orig = byId.get(node.id);
              if (!orig) return node;
              return { ...orig, x: orig.x + dx, y: orig.y + dy };
            },
            false,
          );
          const nextBounds: Rect2D = {
            x: active.initialBounds.x + dx,
            y: active.initialBounds.y + dy,
            width: active.initialBounds.width,
            height: active.initialBounds.height,
          };
          active.lastPt = e.canvasPt;
          active.lastBounds = nextBounds;
          ctx.interaction.dragNodeMove(nextBounds, {
            nodeIds: active.initialNodes.map((n) => n.id),
            canvasPt: e.canvasPt,
          });
          active.moved = true;
          return;
        }

        if (active.kind === 'resize') {
          const dxWorld = e.canvasPt.x - active.startPt.x;
          const dyWorld = e.canvasPt.y - active.startPt.y;
          const h = active.handle;

          if (active.initialNodes.length === 1) {
            const orig = active.initialNodes[0];
            const rad = (-orig.rotationDeg * Math.PI) / 180;
            const cos = Math.cos(rad);
            const sin = Math.sin(rad);
            const rotX = dxWorld * cos - dyWorld * sin;
            const rotY = dxWorld * sin + dyWorld * cos;
            const dLocalX = orig.flipX ? -rotX : rotX;
            const dLocalY = orig.flipY ? -rotY : rotY;

            let left = 0;
            let top = 0;
            let right = orig.width;
            let bottom = orig.height;

            if (h.includes('w')) left = Math.min(right - 1, dLocalX);
            if (h.includes('e')) right = Math.max(left + 1, orig.width + dLocalX);
            if (h.includes('n')) top = Math.min(bottom - 1, dLocalY);
            if (h.includes('s')) bottom = Math.max(top + 1, orig.height + dLocalY);

            let newW = Math.max(1, right - left);
            let newH = Math.max(1, bottom - top);

            if (e.shiftKey && h.length === 2 && orig.width > 0 && orig.height > 0) {
              const aspect = orig.width / orig.height;
              if (newW / newH > aspect) {
                newH = newW / aspect;
              } else {
                newW = newH * aspect;
              }
              if (h.includes('w')) left = right - newW;
              else right = left + newW;
              if (h.includes('n')) top = bottom - newH;
              else bottom = top + newH;
            }

            const oldMat = composeNodeMatrix(orig);
            const newCenterWorld = transformPoint(oldMat, {
              x: (left + right) / 2,
              y: (top + bottom) / 2,
            });

            ctx.doc.updateNode(
              orig.id,
              () => {
                const base: SceneNode = {
                  ...orig,
                  x: newCenterWorld.x - newW / 2,
                  y: newCenterWorld.y - newH / 2,
                  width: newW,
                  height: newH,
                };
                if (orig.kind === 'group' && 'children' in orig) {
                  return {
                    ...base,
                    children: scaleGroupChildren(
                      orig as GroupNode,
                      newW / Math.max(1, orig.width),
                      newH / Math.max(1, orig.height),
                    ),
                  } as GroupNode;
                }
                return base;
              },
              false,
            );
            active.moved = true;
            return;
          }

          // Multi-node proportional resize inside initialBounds
          const ob = active.initialBounds;
          let left = ob.x;
          let top = ob.y;
          let right = ob.x + ob.width;
          let bottom = ob.y + ob.height;
          if (h.includes('w')) left = Math.min(right - 1, ob.x + dxWorld);
          if (h.includes('e')) right = Math.max(left + 1, ob.x + ob.width + dxWorld);
          if (h.includes('n')) top = Math.min(bottom - 1, ob.y + dyWorld);
          if (h.includes('s')) bottom = Math.max(top + 1, ob.y + ob.height + dyWorld);

          const sx = (right - left) / Math.max(1, ob.width);
          const sy = (bottom - top) / Math.max(1, ob.height);
          const byId = new Map(active.initialNodes.map((n) => [n.id, n]));
          ctx.doc.updateNodes(
            active.initialNodes.map((n) => n.id),
            (node) => {
              const orig = byId.get(node.id);
              if (!orig) return node;
              const nextNode: SceneNode = {
                ...orig,
                x: left + (orig.x - ob.x) * sx,
                y: top + (orig.y - ob.y) * sy,
                width: Math.max(1, orig.width * sx),
                height: Math.max(1, orig.height * sy),
              };
              if (orig.kind === 'group' && 'children' in orig) {
                return {
                  ...nextNode,
                  children: scaleGroupChildren(orig as GroupNode, sx, sy),
                } as GroupNode;
              }
              return nextNode;
            },
            false,
          );
          active.moved = true;
          return;
        }

        if (active.kind === 'rotate') {
          const rot = active;
          const curAngle =
            (Math.atan2(
              e.canvasPt.y - rot.center.y,
              e.canvasPt.x - rot.center.x,
            ) *
              180) /
            Math.PI;
          let delta = curAngle - rot.startAngleDeg;
          if (e.shiftKey) {
            delta = snapAngle(delta, 15);
          }

          const byId = new Map(rot.initialNodes.map((n) => [n.id, n]));
          const rad = (delta * Math.PI) / 180;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);

          ctx.doc.updateNodes(
            rot.initialNodes.map((n) => n.id),
            (node) => {
              const orig = byId.get(node.id);
              if (!orig) return node;
              if (rot.initialNodes.length === 1) {
                const nextRot = orig.rotationDeg + delta;
                return {
                  ...orig,
                  rotationDeg: e.shiftKey ? snapAngle(nextRot, 15) : nextRot,
                };
              }
              const ocx = orig.x + orig.width / 2 - rot.center.x;
              const ocy = orig.y + orig.height / 2 - rot.center.y;
              const rcx = rot.center.x + (ocx * cos - ocy * sin);
              const rcy = rot.center.y + (ocx * sin + ocy * cos);
              return {
                ...orig,
                x: rcx - orig.width / 2,
                y: rcy - orig.height / 2,
                rotationDeg: orig.rotationDeg + delta,
              };
            },
            false,
          );
          rot.moved = true;
        }
      };

      const onPointerEnd = (e: PointerInputEvent, allowDrop: boolean): void => {
        const activeModeId = ctx.interaction.activeMode$.get();
        if (activeModeId !== null) {
          ctx.interaction.getMode(activeModeId)?.onPointerUp?.(e);
          return;
        }

        if (e.pointerType === 'touch') {
          touchPts.delete(e.pointerId);
          if (active?.kind === 'pinch' || active?.kind === 'viewport-pinch') {
            if (touchPts.size === 1) {
              startStagger();
            }
            if (touchPts.size < 2) {
              finishGesture(e.canvasPt, false);
            }
            return;
          }
          if (touchPts.size === 0) {
            clearStagger();
          }
        }

        finishGesture(e.canvasPt, allowDrop);
      };

      const onPointerUp = (e: PointerInputEvent): void => {
        onPointerEnd(e, true);
      };

      ctx.commands.register('gestures.pointerDown', onPointerDown);
      ctx.commands.register('gestures.pointerMove', onPointerMove);
      ctx.commands.register('gestures.pointerUp', onPointerUp);

      if (options.target) {
        const toPointerInput = (ev: PointerEvent): PointerInputEvent => ({
          pointerId: ev.pointerId,
          pointerType: ev.pointerType,
          clientX: ev.clientX,
          clientY: ev.clientY,
          canvasPt: ctx.viewport.screenToCanvas({ x: ev.offsetX, y: ev.offsetY }),
          button: ev.button,
          buttons: ev.buttons,
          shiftKey: ev.shiftKey,
          ctrlKey: ev.ctrlKey,
          metaKey: ev.metaKey,
          altKey: ev.altKey,
        });

        ctx.onDom(options.target, 'pointerdown', (ev) => {
          const pe = ev as PointerEvent;
          (options.target as { setPointerCapture?: (id: number) => void }).setPointerCapture?.(
            pe.pointerId,
          );
          onPointerDown(toPointerInput(pe));
        });
        ctx.onDom(options.target, 'pointermove', (ev) =>
          onPointerMove(toPointerInput(ev as PointerEvent)),
        );
        ctx.onDom(options.target, 'pointerup', (ev) =>
          onPointerUp(toPointerInput(ev as PointerEvent)),
        );
        ctx.onDom(options.target, 'pointercancel', (ev) =>
          onPointerEnd(toPointerInput(ev as PointerEvent), false),
        );
      }
    },
  };
}
