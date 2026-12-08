import { type DeckDocument, SLIDE_HEIGHT, SLIDE_WIDTH, type Slide } from "@slides/deck-model";
import { SlideStyles, SlideView } from "@slides/slide-renderer";
import {
	ChevronLeft,
	ChevronRight,
	Copy,
	ImageIcon,
	Pencil,
	Plus,
	SquareSplitHorizontal,
	Trash2,
	X,
} from "lucide-react";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogFooter } from "~/components/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SHORT_VIEWPORT, useMediaQuery } from "~/lib/useMediaQuery";
import { useEditor, useEditorStore, useReadOnly } from "./core/EditorContext";
import { assetUrl } from "~/lib/asset-url";
import { SlideThumb } from "~/components/SlideThumb";
import {
	addSlide,
	canRemoveSlides,
	duplicateSlide,
	moveSlide,
	removeSlides,
	reorderSlides,
	setSlidesSkipped,
	skipLabel,
} from "./core/commands";
import { SlideErrorBoundary } from "./SlideErrorBoundary";

const THUMB_HEIGHT = 84;
/** Thumbnails mount their slide DOM once within this distance of the strip's visible area. */
const MOUNT_MARGIN = "0px 600px";
/** Leading thumbnails that mount immediately: they are on screen before any observer fires. */
const EAGER_COUNT = 12;

/** Slide strip below the canvas: ordered thumbnails rendered by the shared renderer at a small scale. */
export function Rail({
	commentCounts,
}: {
	/** Open comment threads per slide id, shown as a pill on its thumbnail. */
	commentCounts: Record<string, number>;
}) {
	const store = useEditorStore();
	const doc = useEditor((s) => s.doc);
	const activeSlideId = useEditor((s) => s.activeSlideId);
	const readOnly = useReadOnly();
	const leased = useEditor((s) => !!s.leased);
	const agentSlideId = useEditor((s) => s.agentSlideId);
	const short = useMediaQuery(SHORT_VIEWPORT);
	const thumbHeight = short ? 52 : THUMB_HEIGHT;
	const scale = thumbHeight / SLIDE_HEIGHT;
	const thumbWidth = SLIDE_WIDTH * scale;
	const uuid = () => crypto.randomUUID();
	const listRef = useRef<HTMLOListElement>(null);
	const [dragging, setDragging] = useState<string | null>(null);
	const [dragOver, setDragOver] = useState<string | null>(null);
	const [sectionModal, setSectionModal] = useState<{
		mode: "start" | "rename";
		slideId: string;
		initial: string;
	} | null>(null);
	const [sectionTitle, setSectionTitle] = useState("");

	// Keep the active slide visible however it was selected (chat, stage, shortcuts).
	useEffect(() => {
		const list = listRef.current;
		if (!list || !activeSlideId) return;
		const item = list.querySelector<HTMLElement>(
			`[data-slide-id="${CSS.escape(activeSlideId)}"]`,
		);
		if (!item) return;
		const l = list.getBoundingClientRect();
		const r = item.getBoundingClientRect();
		if (r.left >= l.left && r.right <= l.right) return;
		list.scrollTo({
			left: list.scrollLeft + r.left - l.left - (l.width - r.width) / 2,
			behavior: "smooth",
		});
	}, [activeSlideId]);

	// A vertical mouse wheel scrolls the slide strip sideways.
	useEffect(() => {
		const list = listRef.current;
		if (!list) return;
		const onWheel = (e: WheelEvent) => {
			// Leave horizontal gestures (trackpads, shift+wheel) and pinch-zoom to the browser.
			if (e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
			if (list.scrollWidth <= list.clientWidth) return;
			const unit =
				e.deltaMode === WheelEvent.DOM_DELTA_LINE
					? 40
					: e.deltaMode === WheelEvent.DOM_DELTA_PAGE
						? list.clientWidth
						: 1;
			e.preventDefault();
			list.scrollLeft += e.deltaY * unit;
		};
		list.addEventListener("wheel", onWheel, { passive: false });
		return () => list.removeEventListener("wheel", onWheel);
	}, []);

	const addSlideAfter = (afterId: string | null) => addSlide(store, afterId);
	const removeSlide = (id: string) => {
		const idx = doc.slideOrder.indexOf(id);
		const next = doc.slideOrder[idx + 1] ?? doc.slideOrder[idx - 1] ?? null;
		void removeSlides(store, [id]).then((ok) => ok && next && store.setActiveSlide(next));
	};
	// Sections (Claude Slides' outline rows): a section starts at a slide and runs to the next one.
	const sectionByStart = useMemo(
		() => new Map(doc.sections.map((s) => [s.startSlideId, s])),
		[doc.sections],
	);
	const sectionAt = (id: string) => sectionByStart.get(id);
	// One shared IntersectionObserver for all lazy rail thumbnails instead of one per slide.
	const observerCallbacks = useRef(new Map<Element, () => void>());
	const observerRef = useRef<IntersectionObserver | null>(null);
	useEffect(() => {
		const root = listRef.current;
		if (!root) return;
		const io = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					if (!entry.isIntersecting) continue;
					const cb = observerCallbacks.current.get(entry.target);
					if (cb) {
						observerCallbacks.current.delete(entry.target);
						io.unobserve(entry.target);
						cb();
					}
				}
			},
			{ root, rootMargin: MOUNT_MARGIN },
		);
		observerRef.current = io;
		for (const el of observerCallbacks.current.keys()) io.observe(el);
		return () => {
			io.disconnect();
			observerRef.current = null;
		};
	}, []);
	const observeThumb = useCallback((node: HTMLElement, onNear: () => void) => {
		observerCallbacks.current.set(node, onNear);
		observerRef.current?.observe(node);
		return () => {
			observerCallbacks.current.delete(node);
			observerRef.current?.unobserve(node);
		};
	}, []);
	const setSections = (sections: typeof doc.sections, label: string) =>
		void store.commit(
			[
				{
					type: "deck.set",
					changes: {
						sections: [...sections].sort(
							(a, b) =>
								doc.slideOrder.indexOf(a.startSlideId) -
								doc.slideOrder.indexOf(b.startSlideId),
						),
					},
				},
			],
			label,
		);
	const startSection = (id: string) => {
		setSectionTitle("");
		setSectionModal({ mode: "start", slideId: id, initial: "" });
	};
	const renameSection = (id: string) => {
		const section = sectionAt(id);
		if (!section) return;
		setSectionTitle(section.title);
		setSectionModal({ mode: "rename", slideId: id, initial: section.title });
	};
	const submitSection = (e: React.FormEvent) => {
		e.preventDefault();
		if (!sectionModal) return;
		const title = sectionTitle.trim();
		if (!title) return;
		if (sectionModal.mode === "start") {
			setSections(
				[
					...doc.sections,
					{ id: uuid(), title, description: "", startSlideId: sectionModal.slideId },
				],
				"Start section",
			);
		} else {
			const section = sectionAt(sectionModal.slideId);
			if (section && title !== section.title) {
				setSections(
					doc.sections.map((s) => (s.id === section.id ? { ...s, title } : s)),
					"Rename section",
				);
			}
		}
		setSectionModal(null);
	};
	const removeSection = (id: string) =>
		setSections(
			doc.sections.filter((s) => s.startSlideId !== id),
			"Remove section",
		);
	const dropSlide = (targetId: string) => {
		if (!dragging || dragging === targetId) return;
		const ids = doc.slideOrder.filter((id) => id !== dragging);
		ids.splice(ids.indexOf(targetId), 0, dragging);
		reorderSlides(store, ids);
	};

	const pendingCount = doc.slideOrder.filter((id) => doc.slides[id]?.status === "pending").length;
	return (
		<aside
			aria-label="Slides"
			className="flex shrink-0 items-stretch border-t border-border bg-surface-2"
			data-testid="rail"
		>
			<SlideStyles />
			{pendingCount && leased ? (
				<div
					className="flex shrink-0 items-center gap-1.5 border-r border-border px-3 text-2xs text-muted-foreground"
					data-testid="rail-progress"
					title={`The agent is still adding slides (${doc.slideOrder.length - pendingCount} of ${doc.slideOrder.length} so far)`}
				>
					<span className="size-2 animate-pulse rounded-full bg-brand" />
					<span className="font-mono">
						{doc.slideOrder.length - pendingCount}/{doc.slideOrder.length}
					</span>
				</div>
			) : null}
			<ol
				ref={listRef}
				className={`flex flex-1 items-center gap-2 overflow-x-auto px-3 ${short ? "py-1.5" : "py-2"}`}
			>
				{doc.slideOrder.map((id, index) => {
					const slide = doc.slides[id]!;
					const active = id === activeSlideId;
					return (
						// Drag-and-drop reorder lives on the item; the button inside handles selection and keys.
						// oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
						<li
							key={id}
							draggable={!readOnly}
							onDragStart={(e) => {
								setDragging(id);
								e.dataTransfer.effectAllowed = "move";
								e.dataTransfer.setData("text/plain", id);
							}}
							onDragOver={(e) => {
								if (!dragging) return;
								e.preventDefault();
								e.dataTransfer.dropEffect = "move";
								if (dragOver !== id) setDragOver(id);
							}}
							onDragLeave={() => {
								if (dragOver === id) setDragOver(null);
							}}
							onDrop={(e) => {
								e.preventDefault();
								dropSlide(id);
								setDragging(null);
								setDragOver(null);
							}}
							onDragEnd={() => {
								setDragging(null);
								setDragOver(null);
							}}
							className={`group/slide relative shrink-0 ${sectionAt(id) ? "ml-2 border-l-2 border-brand/40 pl-2" : ""} ${dragging === id ? "opacity-50" : ""} ${dragOver === id && dragging !== id ? "rounded-md ring-2 ring-brand/60 ring-offset-2" : ""}`}
							data-testid="rail-slide"
							data-slide-id={id}
							data-active={active ? "1" : "0"}
						>
							{sectionAt(id) ? (
								<button
									type="button"
									onDoubleClick={() => !readOnly && renameSection(id)}
									title={`Section: ${sectionAt(id)!.title}${readOnly ? "" : " (double-click to rename)"}`}
									className="absolute -top-2 left-2 z-10 max-w-[90%] truncate rounded-sm bg-surface-2 px-1 text-[10px] leading-3 font-medium text-brand"
									data-testid="rail-section"
								>
									{sectionAt(id)!.title}
								</button>
							) : null}
							<button
								type="button"
								aria-label={`Slide ${index + 1}: ${slide.title || "Untitled"}${slide.status === "pending" ? " (still being written)" : ""}`}
								aria-current={active ? "true" : undefined}
								onClick={() => store.setActiveSlide(id)}
								className={`block overflow-hidden rounded-md border bg-white text-left outline-none focus-visible:ring-2 focus-visible:ring-ring ${active ? "border-brand ring-1 ring-brand" : "border-border hover:border-border-strong"} ${slide.skipped ? "opacity-50" : ""}`}
								style={{ width: thumbWidth + 2, height: thumbHeight + 2 }}
							>
								{slide.status === "pending" ? (
									// A reserved slot: Claude has the title but has not written the slide yet.
									<span
										className="flex h-full w-full animate-pulse flex-col justify-end gap-1 bg-surface-2 p-2"
										data-testid="rail-slide-pending"
									>
										<span className="line-clamp-2 text-[10px] leading-tight text-muted-foreground">
											{slide.title || "Untitled"}
										</span>
									</span>
								) : (
									<Thumbnail
										slide={slide}
										theme={doc.theme}
										faces={doc.faces}
										eager={active || index < EAGER_COUNT}
										scale={scale}
										observe={observeThumb}
									/>
								)}
							</button>
							{commentCounts[id] ? (
								<span
									className="absolute top-1 right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-brand px-1 font-mono text-[10px] text-white"
									aria-label={`${commentCounts[id]} open ${commentCounts[id] === 1 ? "comment" : "comments"}`}
									data-testid="rail-comment-count"
								>
									{commentCounts[id]}
								</span>
							) : null}
							{agentSlideId === id ? (
								<span
									className="absolute -top-1.5 -left-1.5 z-10 flex size-4 items-center justify-center rounded-full border border-border bg-background shadow-sm"
									title="Last changed by your agent"
									data-testid="rail-agent-marker"
								>
									<span className="size-2 rounded-full bg-brand" />
								</span>
							) : null}
							{/* Bottom-right, so the number never covers a slide title; slides are white paper. */}
							<span className="absolute right-1 bottom-1 rounded-sm bg-white/90 px-1 font-mono text-[10px] text-muted-foreground">
								{index + 1}
							</span>
							{doc.thumbnailSlideId === id ? (
								<ImageIcon
									aria-label="Deck thumbnail"
									className="absolute bottom-1 left-1 size-3 text-muted-foreground"
								/>
							) : null}
							{readOnly ? null : (
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<button
											type="button"
											aria-label={`Slide ${index + 1} actions`}
											className={`absolute top-1 right-1 hidden rounded bg-background/90 px-1 text-xs text-muted-foreground group-focus-within/slide:block group-hover/slide:block data-open:block ${active && !commentCounts[id] ? "[@media(hover:none)]:block" : ""}`}
										>
											…
										</button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="start" side="top">
										<DropdownMenuItem onSelect={() => addSlideAfter(id)}>
											<Plus /> Add slide after
										</DropdownMenuItem>
										<DropdownMenuItem
											onSelect={() => duplicateSlide(store, id)}
										>
											<Copy /> Duplicate slide
										</DropdownMenuItem>
										<DropdownMenuItem
											onSelect={() => moveSlide(store, id, -1)}
											disabled={index === 0}
										>
											<ChevronLeft /> Move left
										</DropdownMenuItem>
										<DropdownMenuItem
											onSelect={() => moveSlide(store, id, 1)}
											disabled={index === doc.slideOrder.length - 1}
										>
											<ChevronRight /> Move right
										</DropdownMenuItem>
										<DropdownMenuSeparator />
										<DropdownMenuItem
											onSelect={() =>
												setSlidesSkipped(store, [id], !slide.skipped)
											}
										>
											{skipLabel(!slide.skipped)}
										</DropdownMenuItem>
										<DropdownMenuItem
											onSelect={() =>
												void store.commit(
													[
														{
															type: "deck.set",
															changes: { thumbnailSlideId: id },
														},
													],
													"Set as thumbnail",
												)
											}
											disabled={slide.status !== "ready"}
										>
											<ImageIcon /> Set as thumbnail
										</DropdownMenuItem>
										<DropdownMenuSeparator />
										{sectionAt(id) ? (
											<>
												<DropdownMenuItem
													onSelect={() => renameSection(id)}
												>
													<Pencil /> Rename section
												</DropdownMenuItem>
												<DropdownMenuItem
													onSelect={() => removeSection(id)}
												>
													<X /> Remove section
												</DropdownMenuItem>
											</>
										) : (
											<DropdownMenuItem onSelect={() => startSection(id)}>
												<SquareSplitHorizontal /> Start a section here
											</DropdownMenuItem>
										)}
										<DropdownMenuSeparator />
										<DropdownMenuItem
											destructive
											onSelect={() => removeSlide(id)}
											disabled={!canRemoveSlides(doc, [id])}
										>
											<Trash2 /> Delete slide
										</DropdownMenuItem>
									</DropdownMenuContent>
								</DropdownMenu>
							)}
						</li>
					);
				})}
				<li className="shrink-0">
					<button
						type="button"
						aria-label="Add slide"
						disabled={readOnly}
						onClick={() => addSlideAfter(activeSlideId)}
						className="flex items-center justify-center rounded-md border border-dashed border-border text-muted-foreground hover:border-border-strong hover:text-foreground disabled:opacity-50"
						style={{ width: thumbWidth + 2, height: thumbHeight + 2 }}
					>
						<Plus className="size-4" />
					</button>
				</li>
			</ol>
			<Dialog
				open={sectionModal !== null}
				onOpenChange={(open) => {
					if (!open) setSectionModal(null);
				}}
			>
				<DialogContent
					title={sectionModal?.mode === "rename" ? "Rename section" : "Start a section"}
					description="Sections group slides in the slide strip and outline."
					data-testid="section-dialog"
				>
					<form onSubmit={submitSection} className="flex flex-col gap-3">
						<Input
							aria-label="Section title"
							// oxlint-disable-next-line jsx-a11y/no-autofocus -- dialog opened to enter a section title
							autoFocus
							value={sectionTitle}
							maxLength={120}
							placeholder="Section title"
							onChange={(e) => setSectionTitle(e.target.value)}
						/>
						<DialogFooter>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => setSectionModal(null)}
							>
								Cancel
							</Button>
							<Button
								type="submit"
								size="sm"
								variant="primary"
								disabled={!sectionTitle.trim()}
							>
								{sectionModal?.mode === "rename" ? "Rename" : "Start section"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</aside>
	);
}

interface ThumbnailProps {
	slide: Slide;
	theme: DeckDocument["theme"];
	faces: DeckDocument["faces"];
	/** Mount the slide right away instead of waiting for the observer. */
	eager: boolean;
	scale: number;
	observe: (node: HTMLElement, onNear: () => void) => () => void;
}

/**
 * One rail thumbnail. The full slide DOM mounts once it nears the visible part of the strip
 * (and then stays); until then only the slide's background renders. applyOps keeps untouched
 * slides, theme and faces by reference, so edits to sibling slides skip this component.
 */
const Thumbnail = memo(function Thumbnail({
	slide,
	theme,
	faces,
	eager,
	scale,
	observe,
}: ThumbnailProps) {
	const ref = useRef<HTMLDivElement>(null);
	const [seen, setSeen] = useState(false);
	const near = eager || seen;
	useEffect(() => {
		const node = ref.current;
		if (!node || near) return;
		return observe(node, () => setSeen(true));
	}, [near, observe]);
	// The renderer reads only this slide plus theme and faces.
	const shown = near ? slide : { ...slide, rootIds: [] };
	const doc = { slides: { [slide.id]: shown }, theme, faces };
	return (
		<SlideThumb
			ref={ref}
			scale={scale}
			data-testid="rail-thumbnail"
			data-mounted={near ? "1" : "0"}
		>
			<SlideErrorBoundary resetKey={slide} compact>
				<SlideView doc={doc} slideId={slide.id} assetUrl={assetUrl} />
			</SlideErrorBoundary>
		</SlideThumb>
	);
});
