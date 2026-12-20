import { loadExcalidrawNode, getDomWindow } from './dom.js';
import { alignContainerLabels, placeArrowLabels, labelsForSvg } from '../../../../layout.ts';
import { fnv1a } from '../../expand-elements.js';
const SERVER_ONLY_KEYS = ['createdAt', 'updatedAt', 'syncedAt', 'source', 'syncTimestamp'];
// Seeds drive roughjs's hand-drawn jitter. Server elements usually carry
// none, and Excalidraw would pick random ones — derive them from the id so
// an unchanged scene renders byte-identically.
function withDeterministicSeeds(element) {
    const seeded = { ...element };
    for (const key of SERVER_ONLY_KEYS)
        delete seeded[key];
    if (typeof seeded.seed !== 'number')
        seeded.seed = (fnv1a(`${seeded.id}:seed`) % 2147483646) + 1;
    if (typeof seeded.versionNonce !== 'number')
        seeded.versionNonce = (fnv1a(`${seeded.id}:nonce`) % 2147483646) + 1;
    return seeded;
}
// Turn canvas-server elements (agent shorthand like label/start/end) or
// native Excalidraw elements into the scene the canvas tab would display.
// This is the tab's own preparation code (frontend/src/utils/scene.ts:
// convertToExcalidrawElements + bound-text centering + restore), bundled in,
// so headless renders match what the user sees.
export async function prepareScene(elements) {
    const mod = await loadExcalidrawNode();
    return placeArrowLabels(alignContainerLabels(mod.prepareServerScene(elements.map(withDeterministicSeeds)), elements));
}
function regionMarker(preparedElements, region, markerLink) {
    const ids = new Set(preparedElements.map((el) => el.id));
    let id = '__region_crop_marker__';
    while (ids.has(id))
        id = `__region_crop_marker_${Math.random().toString(36).slice(2)}__`;
    return {
        id,
        type: 'rectangle',
        x: region.x,
        y: region.y,
        width: region.width,
        height: region.height,
        angle: 0,
        strokeColor: 'transparent',
        backgroundColor: 'transparent',
        fillStyle: 'solid',
        strokeWidth: 0,
        strokeStyle: 'solid',
        roughness: 0,
        opacity: 0,
        groupIds: [],
        frameId: null,
        roundness: null,
        seed: 1,
        version: 1,
        versionNonce: 1,
        isDeleted: false,
        boundElements: null,
        updated: 1,
        link: markerLink,
        locked: false,
    };
}
function cropSvgToRegion(svg, region, markerLink, background) {
    const anchor = [...svg.querySelectorAll('a')].findLast((node) => node.getAttribute('href') === markerLink);
    const transform = anchor?.firstElementChild?.getAttribute('transform') ?? '';
    const match = transform.match(/translate\(\s*([^\s,)]+)[\s,]+([^\s,)]+)\s*\)/);
    if (!anchor || !match)
        throw new Error('Failed to locate screenshot region in exported SVG');
    const vx = Number(match[1]);
    const vy = Number(match[2]);
    if (!Number.isFinite(vx) || !Number.isFinite(vy))
        throw new Error('Failed to resolve screenshot region coordinates');
    anchor.remove();
    if (background) {
        const bg = [...svg.children].find(
            (child) =>
                child.tagName.toLowerCase() === 'rect' &&
                child.getAttribute('x') === '0' &&
                child.getAttribute('y') === '0' &&
                !child.hasAttribute('transform'),
        );
        if (bg) {
            bg.setAttribute('x', `${vx}`);
            bg.setAttribute('y', `${vy}`);
            bg.setAttribute('width', `${region.width}`);
            bg.setAttribute('height', `${region.height}`);
        }
    }
    svg.setAttribute('viewBox', `${vx} ${vy} ${region.width} ${region.height}`);
    svg.setAttribute('width', `${region.width}`);
    svg.setAttribute('height', `${region.height}`);
}
export async function renderSvgWithExcalidraw(preparedElements, files, options) {
    const mod = await loadExcalidrawNode();
    const win = getDomWindow();
    const region = options.region;
    const markerLink = region ? `https://region-crop.excalidraw.invalid/${crypto.randomUUID()}` : null;
    const baseElements = labelsForSvg(preparedElements);
    // Offscreen filters and masks can panic resvg on an empty intersection.
    // Use Excalidraw's world bounds, including rotation and line points.
    const visible = !region ? baseElements : baseElements.filter(el => {
        const [x, y, right, bottom] = mod.getCommonBounds([el]);
        const pad = el.type === 'image' ? 0 : 32 + (el.strokeWidth ?? 1) * 2;
        return right + pad > region.x && x - pad < region.x + region.width &&
            bottom + pad > region.y && y - pad < region.y + region.height;
    });
    const elements = region && markerLink ? [...visible, regionMarker(baseElements, region, markerLink)] : visible;
    const svg = await mod.exportToSvg({
        elements,
        appState: {
            exportBackground: options.background,
            viewBackgroundColor: options.viewBackgroundColor,
            exportWithDarkMode: options.dark,
            exportScale: 1,
            exportEmbedScene: false,
            // Same frame rendering as the live tab
            frameRendering: { enabled: true, name: true, outline: true, clip: true }
        },
        files,
        exportPadding: region ? 0 : options.padding,
        exportingFrame: options.exportingFrame ?? null,
        skipInliningFonts: true,
        renderEmbeddables: false
    });
    if (region && markerLink) {
        cropSvgToRegion(svg, region, markerLink, options.background);
    }
    // Excalidraw sets an explicit xmlns attribute; jsdom's serializer also emits
    // the namespace declaration, producing a duplicate attribute that XML
    // parsers reject. Browsers dedupe it, so drop the explicit one here.
    svg.removeAttribute('xmlns');
    return new win.XMLSerializer().serializeToString(svg);
}
