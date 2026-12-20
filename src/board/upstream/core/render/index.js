import { settings } from "../../../../config.ts";
import { prepareScene, renderSvgWithExcalidraw } from './excalidraw-node/index.js';
import { svgToPng } from './png.js';
import { collectFontEntriesFromSvg, fontFaceCss, fontFilesFor, needsSystemFonts, rewriteFontFamilies, substitutedFamilies } from './fonts.js';
export class RenderError extends Error {
    status;
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}
export const MAX_SCALE = 4;
export const DEFAULT_PADDING = 10;
export const DEFAULT_MAX_DIMENSION = 8192;
export const DEFAULT_MAX_PIXELS = 33_554_432;
export function maxDimension() {
    const raw = settings.renderMaxDim;
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_DIMENSION;
}
export function maxPixels(limit = maxDimension()) {
    return Math.min(DEFAULT_MAX_PIXELS, limit * limit);
}
function validateRegion(region) {
    if (region === undefined)
        return undefined;
    if (!region || typeof region !== 'object' || Array.isArray(region)) {
        throw new RenderError('region must have finite x, y and positive width, height');
    }
    const { x, y, width, height } = region;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw new RenderError('region must have finite x, y and positive width, height');
    }
    return { x, y, width, height };
}
function checkRegionBounds(region, format, scale) {
    const limit = maxDimension();
    if (region.width > limit || region.height > limit) {
        throw new RenderError(`region (${Math.ceil(region.width)}x${Math.ceil(region.height)}) exceeds maximum dimension ${limit}px`);
    }
    if (format !== 'png')
        return;
    const outWidth = Math.ceil(region.width * scale);
    const outHeight = Math.ceil(region.height * scale);
    if (Math.round(region.width * scale) < 1 || Math.round(region.height * scale) < 1) {
        throw new RenderError('region output must be at least 1x1 pixels');
    }
    if (outWidth > limit || outHeight > limit) {
        throw new RenderError(`screenshot output (${outWidth}x${outHeight}) exceeds maximum dimension ${limit}px; use a smaller region or lower scale`);
    }
    const pixelLimit = maxPixels(limit);
    if (outWidth * outHeight > pixelLimit) {
        throw new RenderError(`screenshot output (${outWidth}x${outHeight}) exceeds maximum pixel budget (${pixelLimit}); use a smaller region or lower scale`);
    }
}
export function validateRenderOptions(options) {
    if (options.format !== 'png' && options.format !== 'svg') {
        throw new RenderError('format must be "png" or "svg"');
    }
    if (options.theme !== undefined && options.theme !== 'light' && options.theme !== 'dark') {
        throw new RenderError('theme must be "light" or "dark"');
    }
    if (options.dark !== undefined && options.theme !== undefined && options.dark !== (options.theme === 'dark')) {
        throw new RenderError('theme and dark disagree');
    }
    const scale = options.scale ?? 1;
    if (!Number.isFinite(scale) || scale < 1 || scale > MAX_SCALE) {
        throw new RenderError(`scale must be a number between 1 and ${MAX_SCALE}`);
    }
    const padding = options.padding ?? DEFAULT_PADDING;
    if (!Number.isFinite(padding) || padding < 0) {
        throw new RenderError('padding must be a non-negative number');
    }
    if (options.elementIds && options.frameId) {
        throw new RenderError('elementIds and frameId are mutually exclusive');
    }
    const region = validateRegion(options.region);
    if (region && options.frameId) {
        throw new RenderError('region and frameId are mutually exclusive');
    }
    if (options.elementIds && (!Array.isArray(options.elementIds) || options.elementIds.length === 0)) {
        throw new RenderError('elementIds must be a non-empty array of element ids');
    }
    if (region) {
        checkRegionBounds(region, options.format, scale);
    }
    const dark = options.theme !== undefined ? options.theme === 'dark' : (options.dark ?? false);
    return {
        format: options.format,
        background: options.background ?? true,
        viewBackgroundColor: options.viewBackgroundColor ?? '#ffffff',
        dark,
        scale,
        padding,
        embedFonts: options.embedFonts ?? true,
        region,
        elementIds: options.elementIds,
        frameId: options.frameId,
        systemFonts: options.systemFonts
    };
}
// Keep the requested elements plus the text bound to them, so a selected
// shape still shows its label. Arrows bound to selected shapes are not pulled
// in implicitly — the caller decides what goes in the picture.
export function selectElements(elements, elementIds) {
    const wanted = new Set(elementIds);
    const byId = new Map(elements.map(el => [el.id, el]));
    const missing = elementIds.filter(id => !byId.has(id));
    if (missing.length > 0) {
        throw new RenderError(`Unknown element id(s): ${missing.join(', ')}`, 404);
    }
    return elements.filter(el => wanted.has(el.id) || (el.type === 'text' && el.containerId && wanted.has(el.containerId)));
}
export function findFrame(elements, frameId) {
    const frame = elements.find(el => el.id === frameId);
    if (!frame)
        throw new RenderError(`Unknown frame id: ${frameId}`, 404);
    if (frame.type !== 'frame' && frame.type !== 'magicframe') {
        throw new RenderError(`Element ${frameId} is a ${frame.type}, not a frame`);
    }
    return frame;
}
function svgDimensions(svg) {
    const root = svg.match(/^<svg[^>]*>/)?.[0] ?? '';
    const width = Number(root.match(/\swidth="([^"]+)"/)?.[1]);
    const height = Number(root.match(/\sheight="([^"]+)"/)?.[1]);
    return { width: Number.isFinite(width) ? width : 0, height: Number.isFinite(height) ? height : 0 };
}
export async function renderScene(scene, rawOptions) {
    const options = validateRenderOptions(rawOptions);
    const warnings = [];
    const live = await prepareScene(scene.elements.filter(el => el && !el.isDeleted));
    const elements = options.elementIds ? selectElements(live, options.elementIds) : live;
    const exportingFrame = options.frameId ? findFrame(live, options.frameId) : null;
    let svg = await renderSvgWithExcalidraw(elements, scene.files ?? {}, {
        background: options.background,
        viewBackgroundColor: options.viewBackgroundColor,
        dark: options.dark,
        padding: options.padding,
        region: options.region,
        exportingFrame
    });
    const fontEntries = collectFontEntriesFromSvg(svg);
    svg = rewriteFontFamilies(svg, fontEntries);
    warnings.push(...substitutedFamilies(fontEntries));
    const { width, height } = svgDimensions(svg);
    if (options.format === 'svg') {
        if (options.embedFonts) {
            svg = svg.replace(/<style class="style-fonts">[\s\S]*?<\/style>/, () => `<style class="style-fonts">\n${fontFaceCss(fontEntries)}\n</style>`);
        }
        return { format: 'svg', data: svg, width, height, warnings };
    }
    let scale = options.scale;
    const largest = Math.max(width, height);
    const limit = maxDimension();
    const pixelLimit = maxPixels(limit);
    const area = width * height;
    const edgeScale = largest > 0 && largest * scale > limit ? limit / largest : scale;
    const pixelScale = area > 0 && area * scale * scale > pixelLimit ? Math.sqrt(pixelLimit / area) : scale;
    const capped = Math.min(scale, edgeScale, pixelScale);
    if (capped < scale) {
        if (options.region) {
            throw new RenderError(`screenshot output (${Math.ceil(width * scale)}x${Math.ceil(height * scale)}) exceeds safe render limits (${limit}px max edge, ${pixelLimit} max pixels); use a smaller region or lower scale`);
        }
        // May go below 1 when the scene itself is larger than the limit; the cap
        // exists to bound memory, so the image shrinks rather than failing.
        scale = Math.floor(capped * 1000) / 1000;
        if (scale <= 0 || Math.round(width * scale) < 1 || Math.round(height * scale) < 1) {
            throw new RenderError(`scene dimensions (${Math.ceil(width)}x${Math.ceil(height)}) cannot fit within ${limit}px; pass a region to render part of the board`);
        }
        warnings.push(
            pixelScale < edgeScale
                ? `scale reduced to ${scale} so the image stays within ${pixelLimit} pixels`
                : `scale reduced to ${scale} so the image stays within ${limit}px`,
        );
    }
    if (Math.round(width * scale) < 1 || Math.round(height * scale) < 1) {
        throw new RenderError('screenshot output must be at least 1x1 pixels');
    }
    const loadSystemFonts = options.systemFonts ?? needsSystemFonts(elements);
    if (loadSystemFonts && options.systemFonts === undefined) {
        warnings.push('non-Latin text detected: system fonts were used, so output may differ across machines');
    }
    const png = await svgToPng(svg, {
        scale,
        fontFiles: fontFilesFor(fontEntries),
        loadSystemFonts,
        defaultFontFamily: 'Excalifont'
    });
    return { format: 'png', data: png.data.toString('base64'), width: png.width, height: png.height, warnings };
}
