// 动效基座：animate-ui 的 motion tokens + 自绘组件的 Motion 包装（animate-ui skill 路径 C）。
// Dialog = 居中弹窗（spring 缩放入场、dismiss 出场）；Sheet = 右侧抽屉（滑入、快速滑出）。
// 菜单与 Toast 的动效直接写在 ui.tsx 内（避免与 ui.tsx 循环引用；本文件只单向引用 ui）。
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { AnimatePresence, motion, MotionConfig } from 'motion/react';
import { ease, spring, transition } from '@animate-ui/react/utils/motion';

export { ease, spring, transition };

/** 全局动效开关：系统偏好减弱动效时，位移类动画自动退化（淡入淡出保留） */
export function MotionProvider({ children }: { children: ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}

// —— 居中弹窗：open=false 时留在 DOM 播完退场再卸载（AnimatePresence）——
// 调用方从「{x && <Modal/>}」的条件挂载改为 <Dialog open={x !== null}>，内容随 open 保持挂载

export function Dialog(props: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!props.open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKey);
    // 开弹窗自动聚焦第一个输入控件；无输入控件的确认框无副作用
    const t = window.setTimeout(() => {
      panel.current?.querySelector<HTMLElement>('input, select, textarea')?.focus();
    }, 80);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.clearTimeout(t);
    };
  }, [props.open, props.onClose]);
  return (
    <AnimatePresence>
      {props.open && (
        <motion.div
          className="fixed inset-0 z-20 flex items-center justify-center bg-slate-950/30 p-4 backdrop-blur-[2px]"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2, ease: ease.out }}
          onClick={props.onClose}
        >
          <motion.div
            ref={panel}
            role="dialog"
            aria-modal="true"
            className={`flex max-h-[85vh] w-full flex-col rounded-2xl bg-white shadow-pop ${props.wide === true ? 'max-w-2xl' : 'max-w-lg'}`}
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 4, transition: transition.dismiss }}
            transition={spring.dialog}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
              <h3 className="text-base font-semibold tracking-tight text-slate-900">{props.title}</h3>
              <button
                onClick={props.onClose}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
                aria-label="关闭"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-4 w-4" aria-hidden>
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="overflow-y-auto px-5 py-5">{props.children}</div>
            {props.footer !== undefined && (
              <div className="flex justify-end gap-2 rounded-b-2xl border-t border-slate-100 bg-slate-50/60 px-5 py-3.5">
                {props.footer}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// —— 右侧抽屉：详情/分发等侧栏面板；入场从右滑入，出场快速滑出 ——

export function Sheet(props: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  useEffect(() => {
    if (!props.open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.open, props.onClose]);
  return (
    <AnimatePresence>
      {props.open && (
        <motion.div
          className="fixed inset-0 z-20 bg-slate-950/30 backdrop-blur-[2px]"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2, ease: ease.out }}
          onClick={props.onClose}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            className="absolute inset-y-0 right-0 flex w-full flex-col bg-white shadow-pop sm:w-[600px]"
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%', transition: transition.drawerOut }}
            transition={transition.drawer}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between border-b border-slate-100 px-6 py-4">
              <div className="min-w-0">
                <h3 className="text-base font-semibold tracking-tight text-slate-900">{props.title}</h3>
                {props.subtitle !== undefined && <div className="mt-0.5 text-xs leading-relaxed text-slate-400">{props.subtitle}</div>}
              </div>
              <button
                onClick={props.onClose}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
                aria-label="关闭"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-4 w-4" aria-hidden>
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">{props.children}</div>
            {props.footer !== undefined && (
              <div className="flex items-center justify-between gap-2 border-t border-slate-100 bg-slate-50/60 px-6 py-3.5">
                {props.footer}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
