import { createRequire } from 'module';
// Loaded lazily via require: the package is CommonJS with a native addon,
// and this keeps `import` of the renderer cheap when only SVG is requested.
let resvgModule = null;
function loadResvg() {
    if (!resvgModule) {
        const require = createRequire(import.meta.url);
        resvgModule = require('@resvg/resvg-js');
    }
    return resvgModule;
}
// Excalidraw stores each image once as <symbol><image width="100%" .../></symbol>
// and places it with <use href="#id" width=W height=H>. Browsers size the
// symbol's content to the <use>; resvg does not and draws nothing. Inline
// every such <use> as a plain <image> of the placed size, keeping the use's
// other attributes (opacity, transform for flips, mask for crops).
export function inlineSymbolImages(svg) {
    const symbols = new Map();
    for (const match of svg.matchAll(/<symbol id="([^"]+)">\s*(<image\b[^>]*?)\s*\/?>(?:<\/image>)?\s*<\/symbol>/g)) {
        if (match[1] && match[2])
            symbols.set(match[1], match[2]);
    }
    if (symbols.size === 0)
        return svg;
    return svg.replace(/<use\b([^>]*?)\/?>(?:<\/use>)?/g, (whole, attrs) => {
        const id = attrs.match(/\b(?:xlink:)?href="#([^"]+)"/)?.[1];
        const image = id ? symbols.get(id) : undefined;
        if (!image)
            return whole;
        const width = attrs.match(/\swidth="([^"]+)"/)?.[1];
        const height = attrs.match(/\sheight="([^"]+)"/)?.[1];
        if (!width || !height)
            return whole;
        const sized = image
            .replace(/\swidth="100%"/, ` width="${width}"`)
            .replace(/\sheight="100%"/, ` height="${height}"`);
        const rest = attrs.replace(/\s(?:xlink:)?href="[^"]*"|\swidth="[^"]*"|\sheight="[^"]*"/g, '');
        return `${sized}${rest}/>`;
    });
}
function rasterize(svg, options) {
    const { Resvg } = loadResvg();
    const resvg = new Resvg(inlineSymbolImages(svg), {
        fitTo: { mode: 'zoom', value: options.scale },
        font: {
            loadSystemFonts: options.loadSystemFonts,
            fontFiles: options.fontFiles,
            defaultFontFamily: options.defaultFontFamily
        },
        logLevel: 'off'
    });
    const image = resvg.render();
    return { data: image.asPng(), width: image.width, height: image.height };
}

// A native resvg panic terminates the entire runtime, including the engine
// hosting a Worker. Keep that native boundary in a disposable process.
if (import.meta.main) {
    const { svg, options } = await Bun.stdin.json();
    await Bun.write(Bun.stdout, rasterize(svg, options).data);
}

export async function svgToPng(svg, options) {
    const child = Bun.spawn([process.execPath, import.meta.path], {
        stdin: new Blob([JSON.stringify({ svg, options })]),
        stdout: 'pipe',
        stderr: 'ignore',
        timeout: 30000,
    });
    const [code, bytes] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer()]);
    const data = Buffer.from(bytes);
    if (code !== 0 || data.length < 24 || data.readUInt32BE(0) !== 0x89504e47) {
        throw new Error('PNG renderer failed. Try a smaller region or SVG output.');
    }
    return { data, width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}
