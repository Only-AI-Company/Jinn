// Adapted from Rare UI (https://rareui.com) — Copyright (c) 2026 Swami Malode. See RARE-UI-LICENSE.txt.
import { Check, ChevronDown, Search } from "lucide-react";
import { AnimatePresence, animate, motion, type Transition, useReducedMotion } from "motion/react";
import type React from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { useOverlayGuard } from "@/store/overlayRegistry";

export type PickerModel = {
  id: string;
  name: string;
  provider?: string;
  icon?: React.ReactNode;
  description?: string;
  /** 一句简短的旁注，写在名字右侧（例如所在服务商已停用）。 */
  note?: string;
  speed?: number;
  intelligence?: number;
};

type PanelPosition = { left: number; top: number; opensUp: boolean };

const PANEL_WIDTH = 296;
const EDGE = 10;
const GAP = 8;
const METER_STEPS = 5;

const OPEN_SPRING: Transition = { type: "spring", duration: 0.24, bounce: 0.1 };
const TRACK: Transition = { type: "spring", duration: 0.18, bounce: 0 };
const SLIDE: Transition = { type: "spring", duration: 0.22, bounce: 0.08 };
const INSTANT: Transition = { duration: 0 };

function Meter({ label, value }: { label: string; value: number }) {
  return (
    <span className="flex items-center gap-2">
      <span>{label}</span>
      <span className="flex items-center gap-[3px]" role="img" aria-label={`${value} / ${METER_STEPS}`}>
        {Array.from({ length: METER_STEPS }, (_, i) => (
          <span
            key={i}
            className={cn(
              "h-2.5 w-[3px] rounded-full bg-current transition-opacity duration-300",
              i < value ? "opacity-80" : "opacity-15",
            )}
            style={{ transitionDelay: `${i * 30}ms` }}
          />
        ))}
      </span>
    </span>
  );
}

export type ModelPickerProps = Omit<React.ComponentProps<"div">, "onChange" | "defaultValue" | "children"> & {
  /** 选项只读：选择器从不改写它们，宿主可以传模块级常量。 */
  models: ReadonlyArray<PickerModel>;
  value?: string;
  defaultValue?: string;
  onChange?: (id: string) => void;
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  triggerTestId?: string;
  triggerAriaLabel?: string;
  /** 选项列表的读屏名称。默认是"可用模型"；同一个组件拿去选别的（例如执行权限）时必须换成对应的名字。 */
  listAriaLabel?: string;
  /** 上游没有的补充：`value` 匹配不到任何模型时触发器显示的占位文案（例如"尚未选择模型"）。 */
  placeholder?: string;
  /** 上游没有的补充：宿主对触发器胶囊的尺寸微调（例如与同一工具条内的相邻控件等高）。 */
  triggerClassName?: string;
  /** 上游没有的补充：通知宿主浮层开合，用于 Overlay Guard 保护原生浏览器视图。 */
  onOpenChange?: (open: boolean) => void;
  /**
   * 上游没有的补充：一个安静的管理动作，放在搜索行右侧（搜索框与它之间留出空隙）。点它时浮层
   * 先关，动作再执行。
   */
  footerAction?: { readonly label: string; readonly icon?: React.ReactNode; readonly onClick: () => void };
};

function computePanelPosition(trigger: HTMLElement, panelHeight: number): PanelPosition {
  const rect = trigger.getBoundingClientRect();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const width = Math.min(PANEL_WIDTH, Math.max(220, viewportWidth - EDGE * 2));
  const left = Math.max(EDGE, Math.min(rect.left, viewportWidth - EDGE - width));
  const spaceAbove = rect.top - EDGE - GAP;
  const spaceBelow = viewportHeight - rect.bottom - EDGE - GAP;
  const opensUp = spaceAbove >= panelHeight || spaceAbove >= spaceBelow;
  const rawTop = opensUp ? rect.top - panelHeight - GAP : rect.bottom + GAP;
  const top = Math.max(EDGE, Math.min(rawTop, viewportHeight - EDGE - panelHeight));
  return { left, top, opensUp };
}

function ModelPicker({
  models,
  value,
  defaultValue,
  onChange,
  searchable = true,
  searchPlaceholder = "搜索模型…",
  emptyText = "没有匹配的模型",
  triggerTestId,
  triggerAriaLabel,
  listAriaLabel = "可用模型",
  placeholder,
  triggerClassName,
  onOpenChange,
  footerAction,
  className,
  ...props
}: ModelPickerProps) {
  const reduced = Boolean(useReducedMotion());
  const id = useId();
  const listId = `${id}-list`;
  const [inner, setInner] = useState(defaultValue ?? models[0]?.id);
  const selectedId = value ?? inner;
  const selected = models.find((model) => model.id === selectedId);

  const [open, setOpen] = useState(false);
  // Model picker is a portal menu that can sit over the native browser/light-app WebContentsView.
  useOverlayGuard(open);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState<PanelPosition | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const highlightPlacedRef = useRef(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? models.filter((model) => `${model.name} ${model.provider ?? ""} ${model.id}`.toLowerCase().includes(q))
      : models;
  }, [models, query]);
  const detailed = models.some((model) => model.description || model.speed || model.intelligence);
  const current = filtered[active];

  const show = (): void => {
    if (open) return;
    setQuery("");
    setActive(selected ? Math.max(0, models.indexOf(selected)) : 0);
    highlightPlacedRef.current = false;
    setOpen(true);
    onOpenChange?.(true);
  };

  const close = useCallback(
    (refocus: "keyboard" | "pointer" | false): void => {
      setOpen(false);
      setPosition(null);
      onOpenChange?.(false);
      if (refocus) {
        triggerRef.current?.focus({ preventScroll: true });
      }
    },
    [onOpenChange],
  );

  const choose = (model: PickerModel, via: "keyboard" | "pointer"): void => {
    if (value === undefined) setInner(model.id);
    if (model.id !== selectedId) onChange?.(model.id);
    close(via);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const content = contentRef.current;
    const list = listRef.current;
    if (!trigger || !content || !list) return;

    const updatePosition = (): void => {
      const height = content.offsetHeight || 220;
      setPosition(computePanelPosition(trigger, height));
    };

    const selectedRow = list.querySelector<HTMLElement>('[aria-selected="true"]');
    if (selectedRow && list.scrollHeight > list.clientHeight) {
      list.scrollTop = selectedRow.offsetTop - list.clientHeight / 2 + selectedRow.offsetHeight / 2;
    }
    updatePosition();
    (searchable ? inputRef.current : list)?.focus({ preventScroll: true });

    const observer = new ResizeObserver(updatePosition);
    observer.observe(content);
    window.addEventListener("resize", updatePosition);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updatePosition);
    };
  }, [open, searchable]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target) || contentRef.current?.contains(target)) return;
      close(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") close("keyboard");
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  useLayoutEffect(() => {
    const highlight = highlightRef.current;
    const row = filtered[active] ? listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`) : undefined;
    if (!open || !highlight) {
      highlightPlacedRef.current = false;
      return;
    }
    if (!row) {
      animate(highlight, { opacity: 0 }, reduced ? INSTANT : { duration: 0.12 });
      return;
    }
    const target = { y: row.offsetTop, height: row.offsetHeight, opacity: 1 };
    animate(highlight, target, highlightPlacedRef.current && !reduced ? TRACK : INSTANT);
    highlightPlacedRef.current = true;
  }, [active, filtered, open, reduced]);

  useEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    if (!open || !list || !row) return;
    if (row.offsetTop < list.scrollTop) {
      list.scrollTop = row.offsetTop - 6;
    } else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight + 6;
    }
  }, [active, open]);

  const onPanelKey = (event: React.KeyboardEvent): void => {
    const count = filtered.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (count) setActive((n) => (n + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setActive(event.key === "Home" ? 0 : Math.max(0, count - 1));
    } else if (event.key === "Enter") {
      // IME 组字回车是选词确认，不是选择模型。
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (current) choose(current, "keyboard");
    } else if (event.key === "Escape") {
      event.preventDefault();
      close("keyboard");
    } else if (event.key === "Tab") {
      close(false);
    }
  };

  const onTriggerKey = (event: React.KeyboardEvent): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      show();
    }
  };

  let index = -1;
  const groups: { provider?: string; items: { model: PickerModel; index: number }[] }[] = [];
  for (const model of filtered) {
    index += 1;
    const last = groups[groups.length - 1];
    if (last && last.provider === model.provider) {
      last.items.push({ model, index });
    } else {
      groups.push({ provider: model.provider, items: [{ model, index }] });
    }
  }

  if (!selected && !placeholder) return null;

  const panelNode = open ? (
    <motion.div
      ref={contentRef}
      data-slot="model-picker-panel"
      onKeyDown={onPanelKey}
      initial={reduced ? false : { opacity: 0, y: position?.opensUp === false ? -6 : 6, scale: 0.98 }}
      animate={{ opacity: position ? 1 : 0, y: 0, scale: 1 }}
      transition={reduced ? INSTANT : OPEN_SPRING}
      className="fixed z-60 flex flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-[0_12px_40px_-12px_rgba(0,0,0,0.28)] dark:shadow-[0_16px_44px_-12px_rgba(0,0,0,0.72)]"
      style={{
        width: PANEL_WIDTH,
        maxWidth: `calc(100vw - ${EDGE * 2}px)`,
        left: position?.left ?? -9999,
        top: position?.top ?? -9999,
      }}
    >
      {searchable ? (
        <div className="flex h-10 items-center gap-2 border-b border-border pr-2 pl-3.5 text-muted-foreground">
          <Search className="size-3.5 shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            placeholder={searchPlaceholder}
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            aria-activedescendant={current ? `${id}-option-${active}` : undefined}
            aria-label={searchPlaceholder}
            className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/70"
          />
          {footerAction ? (
            <button
              type="button"
              title={footerAction.label}
              aria-label={footerAction.label}
              // 按下不抢走搜索框的焦点；点击也只做这一件事，不落到面板上。
              onMouseDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                close(false);
                footerAction.onClick();
              }}
              // 回车在搜索框上是「选中当前项」；焦点落在这个按钮上时，回车与空格留给按钮自己。
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") event.stopPropagation();
              }}
              className="ml-1 flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/80 outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              {footerAction.icon}
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        ref={listRef}
        id={listId}
        role="listbox"
        tabIndex={searchable ? undefined : -1}
        aria-label={listAriaLabel}
        aria-activedescendant={!searchable && current ? `${id}-option-${active}` : undefined}
        className="relative overflow-y-auto p-1.5 outline-none [scrollbar-width:none]"
        // 列表与窗口同高时面板会顶满屏幕：上限是应用高度的一半，矮窗口下随之变小。
        style={{ maxHeight: "50vh" }}
      >
        <div
          ref={highlightRef}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 right-1.5 left-1.5 rounded-[10px] bg-accent opacity-0"
        />
        {groups.map((group, g) => (
          <div key={`${group.provider ?? "default"}-${g}`} role="group" aria-label={group.provider}>
            {group.provider ? (
              <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium text-muted-foreground/80">{group.provider}</div>
            ) : null}
            {group.items.map(({ model, index: i }) => {
              const isSelected = model.id === selected?.id;
              return (
                <div
                  key={model.id}
                  id={`${id}-option-${i}`}
                  role="option"
                  aria-selected={isSelected}
                  data-id={model.id}
                  data-index={i}
                  onPointerMove={() => setActive(i)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(model, "pointer")}
                  className={cn(
                    "relative flex h-9 cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 text-[13px] font-medium transition-colors",
                    i === active ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  {model.icon ? (
                    <span data-slot="model-picker-icon" className="relative grid size-3.5 shrink-0 place-items-center">
                      {model.icon}
                    </span>
                  ) : null}
                  <span
                    title={model.name}
                    className="relative min-w-0 flex-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                  >
                    {model.name}
                  </span>
                  {model.note ? (
                    <span className="shrink-0 text-[11px] text-muted-foreground/70">{model.note}</span>
                  ) : null}
                  {isSelected ? <Check className="relative size-3.5 shrink-0 text-primary" /> : null}
                </div>
              );
            })}
          </div>
        ))}
        {!filtered.length ? (
          <div className="px-2.5 py-6 text-center text-[13px] text-muted-foreground">{emptyText}</div>
        ) : null}
      </div>

      {detailed && current ? (
        <div className="flex flex-col gap-1.5 border-t border-border px-3.5 py-2.5 text-[12px] text-muted-foreground">
          <span className="relative grid">
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={current.id}
                initial={reduced ? false : { opacity: 0, y: 3 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduced ? undefined : { opacity: 0, y: -3 }}
                transition={reduced ? INSTANT : SLIDE}
                className="truncate text-foreground/80"
              >
                {current.description ?? current.name}
              </motion.span>
            </AnimatePresence>
          </span>
          {current.speed !== undefined || current.intelligence !== undefined ? (
            <span className="flex items-center gap-5">
              {current.speed !== undefined ? <Meter label="速度" value={current.speed} /> : null}
              {current.intelligence !== undefined ? <Meter label="能力" value={current.intelligence} /> : null}
            </span>
          ) : null}
        </div>
      ) : null}
    </motion.div>
  ) : null;

  return (
    <div ref={rootRef} data-slot="model-picker" className={cn("relative inline-flex", className)} {...props}>
      <button
        ref={triggerRef}
        type="button"
        data-testid={triggerTestId}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={triggerAriaLabel ?? (selected ? `选择模型：${selected.name}` : "选择模型")}
        onClick={() => (open ? close("pointer") : show())}
        onKeyDown={onTriggerKey}
        className={cn(
          "group/model flex h-8 max-w-60 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-secondary/60 pr-2.5 pl-2.5 text-sm font-medium text-foreground/90 outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60",
          open && "bg-accent ring-2 ring-ring/30",
          triggerClassName,
        )}
      >
        {selected?.icon ? (
          <span className="grid size-3.5 shrink-0 place-items-center text-muted-foreground">
            {selected.icon}
          </span>
        ) : null}
        {selected ? (
          <span className="max-w-[180px] truncate">{selected.name}</span>
        ) : (
          <span className="max-w-44 truncate text-muted-foreground">{placeholder}</span>
        )}
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 overflow-hidden text-muted-foreground/70 transition-all duration-150",
            open
              ? "w-3.5 rotate-180"
              : "w-0 opacity-0 group-hover/model:w-3.5 group-hover/model:opacity-100 group-focus-visible/model:w-3.5 group-focus-visible/model:opacity-100",
          )}
        />
      </button>

      {panelNode && typeof document !== "undefined" ? createPortal(panelNode, document.body) : null}
    </div>
  );
}

export { ModelPicker };
export default ModelPicker;
