/**
 * Owns the marker DOM: the containers, the bars, and the values painted into them.
 * The mini player renders into a document of its own, so it is set up separately.
 */

import { waitForElm, watchForElement } from "./dom-watcher";
import {
	markerHeight,
	sectionDatasetKey,
	sectionVariableName,
	sectionVariableValues,
	TRACK_DURATION_VARIABLE,
	stateClassNames,
	STATE_CLASS_NAMES,
	SECTION_VARIABLES,
	type MarkerState,
	type MarkerAnalysis,
} from "./logic";

// Identifies this extension's own rules among every sheet on the page.
const STYLE_SIGNATURE = "section-marker";

// The style tags this file creates, so teardown can take back exactly its own.
const PINNED_STYLE_SELECTOR = "style[data-section-marker-pinned]";
const COPIED_STYLE_SELECTOR = "style[data-section-marker-styles]";
const PLAYBAR_HEIGHT_VARIABLE = "--section-marker-playbar-height";

type Mount = {
	bar: HTMLElement;
	doc: Document;
	sectionContainer: HTMLElement;
	markerContainer: HTMLElement;
	resizeObserver: ResizeObserver;
};

let mounts: Mount[] = [];
let watchedDocuments: Document[] = [];
let lastAnalysis: MarkerAnalysis | null = null;

// State lives here rather than per document,
// so a document that joins late still gets it applied.
let state: MarkerState = "no-data";
let hadNoData = false;
let sectionCount: number | null = null;

let hasInjected = false;
// Set by the disposer, so an analysis still in flight paints nothing back.
let isDisposed = false;

let unwatchProgressBar: (() => void) | null = null;
let stylePinTimer: ReturnType<typeof setTimeout> | null = null;
let miniPlayerPoll: ReturnType<typeof setInterval> | null = null;
let watchesMiniPlayer = false;

const pagehideListeners = new Map<Document, () => void>();

export async function injectInterface(signal: AbortSignal): Promise<() => void> {
	// The loader can evaluate this entry more than once per page.
	if (hasInjected) return () => {};
	hasInjected = true;
	isDisposed = false;

	applyState(document.body);
	pinStyles();

	const dispose = () => {
		unwatchProgressBar?.();
		unwatchProgressBar = null;

		if (watchesMiniPlayer) {
			(window as any).documentPictureInPicture?.removeEventListener?.("enter", pollMiniPlayer);
			watchesMiniPlayer = false;
		}
		stopMiniPlayerPoll();

		const documents = new Set<Document>([document, ...watchedDocuments]);
		watchedDocuments = [];
		for (const doc of documents) clearDocument(doc);

		stopStylePin();
		document.querySelector(PINNED_STYLE_SELECTOR)?.remove();

		state = "no-data";
		hadNoData = false;
		sectionCount = null;
		lastAnalysis = null;

		isDisposed = true;
		// Cleared last, so a later entry call mounts again.
		hasInjected = false;
	};

	// Without it there is nowhere to mount the markers.
	const root = await waitForElm(".Root");

	// Unloaded while waiting, so there is nothing left to mount.
	if (signal.aborted) {
		dispose();
		return () => {};
	}

	if (!root) {
		console.warn("[section-marker-rev] the client root never appeared, so the section markers are not mounted");
		return dispose;
	}

	unwatchProgressBar = watchForElement(
		'.playback-bar :is(.progress-bar, .playback-progressbar, [data-testid="playback-progressbar"])',
		root,
		(el) => {
			mountProgressBar(el as HTMLElement);
		},
		unmountProgressBar,
	);

	watchMiniPlayer();

	return dispose;
}

function applyState(body: HTMLElement) {
	// Toggle every known name, since classList.toggle only adds or removes.
	const classes = stateClassNames({ state, hadNoData, sectionCount });
	for (const className of STATE_CLASS_NAMES) {
		body.classList.toggle(className, classes.includes(className));
	}
}

// The same surface, without this module: the classes and the variables the markers are positioned by.
function clearBodyState(body: HTMLElement) {
	for (const className of STATE_CLASS_NAMES) {
		body.classList.remove(className);
	}

	body.style.removeProperty(sectionVariableName(TRACK_DURATION_VARIABLE));
	delete body.dataset[sectionDatasetKey(TRACK_DURATION_VARIABLE)];
}

function watchMiniPlayer() {
	const pip = (window as any).documentPictureInPicture;
	if (!pip || typeof pip.addEventListener !== "function") return;

	watchesMiniPlayer = true;
	pip.addEventListener("enter", pollMiniPlayer);

	if (pip.window) pollMiniPlayer(); // may already be open
}

// The document from the enter event is not the one the mini player ends up in:
// the client replaces it in chunks, so the live window is re-resolved on a timer.
const MINI_PLAYER_POLL_INTERVAL = 200; // ms

function pollMiniPlayer() {
	if (miniPlayerPoll) return;

	let watched: Document | null = null;

	miniPlayerPoll = setInterval(() => {
		const doc: Document | undefined = (window as any).documentPictureInPicture?.window?.document;

		if (!doc) {
			stopMiniPlayerPoll();
			if (watched) forgetDocument(watched);
			return;
		}

		if (doc !== watched) {
			watched = doc;
			watchDocument(doc);
		}

		for (const bar of Array.from(
			doc.querySelectorAll<HTMLElement>(
				'.playback-bar :is(.progress-bar, .playback-progressbar, [data-testid="playback-progressbar"])',
			),
		)) {
			// The volume slider wears the same classes and must not be marked up
			if (bar.closest('.volume-bar__slider-container, [data-testid="volume-bar"]')) continue;

			mountProgressBar(bar);
		}
	}, MINI_PLAYER_POLL_INTERVAL);
}

function stopMiniPlayerPoll() {
	if (miniPlayerPoll) clearInterval(miniPlayerPoll);
	miniPlayerPoll = null;
}

function watchDocument(doc: Document) {
	if (watchedDocuments.includes(doc)) return;
	watchedDocuments.push(doc);

	if (doc.body) applyState(doc.body);
	copyStyles(doc);

	const onPageHide = () => forgetDocument(doc);
	pagehideListeners.set(doc, onPageHide);
	doc.defaultView?.addEventListener("pagehide", onPageHide, { once: true });
}

function forgetDocument(doc: Document) {
	watchedDocuments = watchedDocuments.filter((watched) => watched !== doc);
	clearDocument(doc);
}

function clearDocument(doc: Document) {
	for (const bar of mounts.filter((mount) => mount.doc === doc).map((mount) => mount.bar)) {
		unmountProgressBar(bar);
	}

	const onPageHide = pagehideListeners.get(doc);
	if (onPageHide) {
		doc.defaultView?.removeEventListener("pagehide", onPageHide);
		pagehideListeners.delete(doc);
	}

	doc.querySelector(COPIED_STYLE_SELECTOR)?.remove();
	if (doc.body) clearBodyState(doc.body);
}

let ownStyleRules: string[] | null = null;

function getOwnStyleRules() {
	if (ownStyleRules) return ownStyleRules;

	const collect = (sheet: CSSStyleSheet) => {
		const found: string[] = [];
		let sheetRules: CSSRuleList;
		try {
			sheetRules = sheet.cssRules;
		} catch {
			return found; // Cross origin sheet, not ours
		}

		for (const rule of Array.from(sheetRules)) {
			if (rule.cssText.includes(STYLE_SIGNATURE)) found.push(rule.cssText);
		}
		return found;
	};

	// The v3 loader hands a module's CSS over on adoptedStyleSheets, which document.styleSheets omits.
	// Once a copy is pinned the rules turn up in both places, hence the de-duplication.
	const rules = Array.from(
		new Set([
			...Array.from(document.adoptedStyleSheets).flatMap(collect),
			...Array.from(document.styleSheets).flatMap(collect as (sheet: CSSStyleSheet) => string[]),
		]),
	);

	// Caching an empty result would leave every later copy empty too.
	if (rules.length > 0) ownStyleRules = rules;

	return rules;
}

// The loader periodically detaches the stylesheet and puts it back a frame or two later,
// which reads as the progress bar flickering.
// A plain <style> in the head is not something it manages, so a pinned copy covers those gaps.
// STYLE_PIN_ATTEMPTS rounds of STYLE_PIN_INTERVAL is how long a missing stylesheet is waited out.
const STYLE_PIN_ATTEMPTS = 20;
const STYLE_PIN_INTERVAL = 250; // ms
let stylePinAttempts = 0;

function pinStyles() {
	if (document.querySelector(PINNED_STYLE_SELECTOR)) return;

	const rules = getOwnStyleRules();
	if (rules.length === 0) {
		// The stylesheet may not have been adopted yet
		if (stylePinAttempts++ < STYLE_PIN_ATTEMPTS) {
			stylePinTimer = setTimeout(pinStyles, STYLE_PIN_INTERVAL);
		}
		return;
	}

	stylePinTimer = null;

	const style = document.createElement("style");
	style.dataset.sectionMarkerPinned = "";
	style.textContent = rules.join("\n");
	document.head.appendChild(style);
}

function stopStylePin() {
	if (stylePinTimer) clearTimeout(stylePinTimer);
	stylePinTimer = null;
	stylePinAttempts = 0;
}

function copyStyles(doc: Document) {
	const rules = getOwnStyleRules();
	if (rules.length === 0) {
		console.warn("[section-marker-rev] could not find the extension stylesheet to copy");
		return;
	}

	const style = doc.createElement("style");
	style.dataset.sectionMarkerStyles = "";
	style.textContent = rules.join("\n");
	(doc.head ?? doc.documentElement).appendChild(style);
}

// The slider area is only as tall as the bar line and clips what overflows it, so the markers cannot live inside it.
function getSliderArea(bar: HTMLElement) {
	return (
		bar.querySelector<HTMLElement>(".x-progressBar-sliderArea") ??
		bar.querySelector<HTMLElement>(".progress-bar") ??
		bar
	);
}

// The element that actually paints the line, not the progress bar component around it:
// a taller playbar grows the component but not the line, and measuring the component leaves a marker inside a tall bar.
function getBarLine(sliderArea: HTMLElement) {
	return (
		sliderArea.querySelector<HTMLElement>(".x-progressBar-fillColor") ??
		sliderArea.querySelector<HTMLElement>(".x-progressBar-progressFillColor") ??
		sliderArea.querySelector<HTMLElement>(".x-progressBar-progressBarBg") ??
		sliderArea.querySelector<HTMLElement>(".x-progressBar-foreground") ??
		sliderArea.querySelector<HTMLElement>(".x-progressBar-middleground") ??
		sliderArea.querySelector<HTMLElement>(".x-progressBar-background")
	);
}

function mountProgressBar(bar: HTMLElement) {
	if (isDisposed || mounts.some((mount) => mount.bar === bar)) return;

	const doc = bar.ownerDocument;
	const view = doc.defaultView ?? window;

	const sectionContainer = doc.createElement("div");
	sectionContainer.classList.add("section-marker-element", "section-marker-sections");

	const markerContainer = doc.createElement("div");
	markerContainer.classList.add("section-marker-element", "section-marker-markers");

	bar.classList.add("section-marker-injected-playbar");

	const sliderArea = getSliderArea(bar);

	// Inside the slider area, so they match the bar's height,
	// and the backdrop-filter samples the played fill behind them.
	sliderArea.appendChild(sectionContainer);

	// On the bar itself, which is positioned and does not clip.
	// Same width as the sections, so the percentages still line up.
	bar.appendChild(markerContainer);

	function setDimensions() {
		// Sized off the line plus a fixed reach, so it stays proud of it on a taller playbar.
		const height = markerHeight({
			line: getBarLine(sliderArea)?.clientHeight,
			slider: sliderArea.clientHeight,
			bar: bar.clientHeight,
		});
		bar.style.setProperty(PLAYBAR_HEIGHT_VARIABLE, height + "px");
	}
	setDimensions();

	const resizeObserver = new view.ResizeObserver(setDimensions);
	resizeObserver.observe(bar);

	const mount: Mount = { bar, doc, sectionContainer, markerContainer, resizeObserver };
	mounts.push(mount);

	// A track may already be loaded, e.g. when the mini player opens midway
	if (lastAnalysis) applyAnalysis(mount, lastAnalysis);
}

function unmountProgressBar(bar: Node) {
	const mount = mounts.find((candidate) => candidate.bar === bar);
	if (!mount) return;

	mounts = mounts.filter((candidate) => candidate !== mount);
	mount.resizeObserver.disconnect();
	mount.bar.classList.remove("section-marker-injected-playbar");
	mount.bar.style.removeProperty(PLAYBAR_HEIGHT_VARIABLE);
	mount.sectionContainer.remove();
	mount.markerContainer.remove();
}

function bodies() {
	const seen = new Set<Document>();
	const result: HTMLElement[] = [];

	for (const doc of [document, ...watchedDocuments]) {
		if (seen.has(doc) || !doc.body) continue;
		seen.add(doc);
		result.push(doc.body);
	}

	return result;
}

function applyStateToAllBodies() {
	for (const body of bodies()) {
		applyState(body);
	}
}

// Every hydrate* entry point checks this, so an analysis still in flight at unload paints nothing.
export function hydrateEmpty() {
	if (isDisposed) return;

	state = "no-data";
	hadNoData = false;
	sectionCount = null;
	lastAnalysis = null;

	applyStateToAllBodies();
}

export function hydrateLoading() {
	if (isDisposed) return;

	// Remember whether this load starts blank, so the markers do not slide in from their previous positions.
	hadNoData = state === "no-data";
	state = "loading";

	applyStateToAllBodies();
}

export function hydrateAnalysis(audioData: MarkerAnalysis) {
	if (isDisposed) return;

	state = "data";
	sectionCount = audioData.sections.length;
	lastAnalysis = audioData;

	applyStateToAllBodies();

	for (const mount of mounts) {
		applyAnalysis(mount, audioData);
	}
}

function applyAnalysis(mount: Mount, audioData: MarkerAnalysis) {
	const markerElms = Array.from(mount.markerContainer.querySelectorAll<HTMLDivElement>(".section-marker-marker"));
	const sectionElms = Array.from(mount.sectionContainer.querySelectorAll<HTMLDivElement>(".section-marker-section"));

	for (let i = markerElms.length; i < audioData.sections.length; i++) {
		const marker = mount.doc.createElement("div");
		marker.classList.add("section-marker-marker");

		const section = mount.doc.createElement("div");
		section.classList.add("section-marker-section");

		[marker, section].forEach((elm) => elm.classList.add(`section-marker-not-exists`));

		mount.markerContainer.appendChild(marker);
		mount.sectionContainer.appendChild(section);

		markerElms.push(marker);
		sectionElms.push(section);
	}

	const view = mount.doc.defaultView ?? window;

	const apply = () => {
		const trackDuration = audioData.track.duration.toString();
		const body = mount.doc.body;

		if (body) {
			body.style.setProperty(sectionVariableName(TRACK_DURATION_VARIABLE), trackDuration);
			body.dataset[sectionDatasetKey(TRACK_DURATION_VARIABLE)] = trackDuration;
		}

		for (let i = 0; i < audioData.sections.length; i++) {
			const marker = markerElms[i] as HTMLDivElement;
			const section = sectionElms[i] as HTMLDivElement;

			[marker, section].forEach((elm) => {
				elm.classList.remove(`section-marker-not-exists`);

				const values = sectionVariableValues(audioData.sections, i);

				for (const variable of SECTION_VARIABLES) {
					const value = values[variable];

					elm.dataset[sectionDatasetKey(variable)] = value;
					elm.style.setProperty(sectionVariableName(variable), value);
				}
			});
		}

		for (let i = audioData.sections.length; i < markerElms.length; i++) {
			const marker = markerElms[i] as HTMLDivElement;
			const section = sectionElms[i] as HTMLDivElement;

			[marker, section].forEach((elm) => elm.classList.add("section-marker-not-exists"));
		}
	};

	// Values go in a frame later so the new elements can transition in.
	// An offscreen document has its rAF throttled away, so there they go direct.
	if (mount.doc.hidden) apply();
	else view.requestAnimationFrame(apply);
}
