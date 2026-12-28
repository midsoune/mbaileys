"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

let _mathjaxInstance = null

function requireOptionalDependency(modulePath, packageName) {
    try {
        return require(modulePath)
    } catch (error) {
        if (error.code === 'MODULE_NOT_FOUND' && error.message.includes(`'${modulePath}'`)) {
            throw new Error(
                `LaTeX rendering requires the optional "${packageName}" dependency. Install it with "npm install ${packageName}".`,
                { cause: error }
            )
        }
        throw error
    }
}

/**
 * Lazy initializer for MathJax components (pure Node.js LaTeX rendering).
 */
function getMathJax() {
    if (!_mathjaxInstance) {
        const { mathjax } = requireOptionalDependency('mathjax-full/js/mathjax.js', 'mathjax-full')
        const { TeX } = requireOptionalDependency('mathjax-full/js/input/tex.js', 'mathjax-full')
        const { SVG } = requireOptionalDependency('mathjax-full/js/output/svg.js', 'mathjax-full')
        const { liteAdaptor } = requireOptionalDependency('mathjax-full/js/adaptors/liteAdaptor.js', 'mathjax-full')
        const { RegisterHTMLHandler } = requireOptionalDependency('mathjax-full/js/handlers/html.js', 'mathjax-full')
        const { AllPackages } = requireOptionalDependency('mathjax-full/js/input/tex/AllPackages.js', 'mathjax-full')

        // Initialize MathJax adaptor & HTML handler
        const adaptor = liteAdaptor()
        RegisterHTMLHandler(adaptor)

        // Configure TeX input with full AMS, physics, symbols, etc.
        const tex = new TeX({
            packages: AllPackages,
            inlineMath: [['$', '$'], ['\\(', '\\)']],
            displayMath: [['$$', '$$'], ['\\[', '\\]']]
        })
        const svgOutput = new SVG({ fontCache: 'local' })
        const htmlDoc = mathjax.document('', { InputJax: tex, OutputJax: svgOutput })

        _mathjaxInstance = { adaptor, htmlDoc }
    }
    return _mathjaxInstance
}

// Maps scales into numeric multipliers
const scaleMap = {
    '10%': 0.1,
    '25%': 0.25,
    '50%': 0.5,
    '75%': 0.75,
    '100%': 1.0,
    '125%': 1.25,
    '150%': 1.5,
    '200%': 2.0,
    '500%': 5.0,
    '1000%': 10.0
}

// Unsupported security-sensitive commands. F23: macro-definition
// commands are banned too -- with AllPackages loaded, a recursive
// \newcommand is a CPU/memory bomb from a short input, and no
// legitimate single equation needs to define macros.
const unsupportedCommands = [
    '\\input', '\\include', '\\write18', '\\immediate', '\\verbatiminput',
    '\\newcommand', '\\renewcommand', '\\providecommand', '\\def', '\\let',
    '\\expandafter', '\\csname', '\\href', '\\url'
]

// F23 bounds: input length, brace nesting, scale, density, output size
const MAX_LATEX_INPUT_CHARS = 10000
const MAX_LATEX_NESTING = 100
const MAX_LATEX_SCALE = 10
const MAX_LATEX_DENSITY = 600
const MAX_LATEX_OUTPUT_PIXELS = 40 * 1000 * 1000
const MAX_LATEX_SVG_BYTES = 5 * 1024 * 1024

const clampScale = (scale) => {
    const num = typeof scale === 'string' ? (scaleMap[scale] ?? parseFloat(scale)) : scale
    if (!Number.isFinite(num) || num <= 0) return 1.0
    return Math.min(num, MAX_LATEX_SCALE)
}

/**
 * Converts LaTeX equation into clean SVG string using MathJax.
 * @param {string} latexInput
 * @param {number|string} [scale=1.0]
 * @returns {string} SVG string
 */
function convertLatexToSvg(latexInput, scale = 1.0) {
    if (!latexInput) {
        throw new Error('[convertLatexToSvg] No LaTeX input provided.')
    }

    if (typeof latexInput !== 'string') {
        throw new Error('[convertLatexToSvg] LaTeX input must be a string.')
    }
    if (latexInput.length > MAX_LATEX_INPUT_CHARS) {
        throw new Error(`[convertLatexToSvg] LaTeX input exceeds ${MAX_LATEX_INPUT_CHARS} characters.`)
    }
    let depth = 0
    for (const ch of latexInput) {
        if (ch === '{') {
            depth += 1
            if (depth > MAX_LATEX_NESTING) {
                throw new Error(`[convertLatexToSvg] LaTeX nesting exceeds ${MAX_LATEX_NESTING} levels.`)
            }
        }
        else if (ch === '}') {
            depth = Math.max(0, depth - 1)
        }
    }
    let eq = latexInput.trim()

    const unsupportedCommandsPresent = unsupportedCommands.filter(cmd => eq.includes(cmd))
    if (unsupportedCommandsPresent.length > 0) {
        throw new Error(`Unsupported command(s) found: ${unsupportedCommandsPresent.join(', ')}. Please remove them and try again.`)
    }

    // Strip document-level wrappers if passed by the user
    eq = eq.replace(/\\documentclass(?:\[[^\]]*\])?\{[^}]+\}/g, '')
    eq = eq.replace(/\\usepackage(?:\[[^\]]*\])?\{[^}]+\}/g, '')
    eq = eq.replace(/\\thispagestyle\{[^}]+\}/g, '')
    eq = eq.replace(/\\begin\{document\}/g, '')
    eq = eq.replace(/\\end\{document\}/g, '')
    eq = eq.trim()

    const { adaptor, htmlDoc } = getMathJax()
    const node = htmlDoc.convert(eq, { display: true })

    // Check for LaTeX syntax errors
    const merror = adaptor.tags(node, 'g').find(g => adaptor.getAttribute(g, 'data-mml-node') === 'merror')
    if (merror) {
        const errorMsg = adaptor.getAttribute(merror, 'data-mjx-error') || 'Syntax error in LaTeX equation'
        throw new Error(`LaTeX Error: ${errorMsg}`)
    }

    let svgString = adaptor.innerHTML(node)
    if (svgString.length > MAX_LATEX_SVG_BYTES) {
        throw new Error('[convertLatexToSvg] Rendered SVG exceeds the size limit.')
    }

    // Scale SVG dimensions if scale != 1.0 (clamped, F23)
    const numScale = clampScale(scale)
    if (numScale && numScale !== 1.0) {
        svgString = svgString.replace(
            /width="([0-9.]+)ex"\s+height="([0-9.]+)ex"/,
            (match, w, h) => `width="${(parseFloat(w) * numScale).toFixed(3)}ex" height="${(parseFloat(h) * numScale).toFixed(3)}ex"`
        )
    }

    return svgString
}

/**
 * Render LaTeX equation to PNG image using MathJax and Sharp.
 * Pure Node.js local rendering without external API dependencies.
 * 
 * @param {string} latexExpr - LaTeX expression
 * @param {Object|number|string} [options] - Options or scale multiplier (defaults to 2.0 / 200% for crisp display)
 * @returns {Promise<{ buffer: Buffer, width: number, height: number }>}
 */
async function renderLatexToPng(latexExpr, options = {}) {
    if (!latexExpr) {
        throw new Error('[renderLatexToPng] No LaTeX input provided.')
    }

    const sharp = requireOptionalDependency('sharp', 'sharp')

    let outputScale = 2.0
    if (typeof options === 'number') {
        outputScale = options
    } else if (typeof options === 'string') {
        outputScale = scaleMap[options] !== undefined ? scaleMap[options] : (parseFloat(options) || 2.0)
    } else if (options && typeof options === 'object') {
        if (options.scale !== undefined) {
            outputScale = typeof options.scale === 'string' ? (scaleMap[options.scale] ?? parseFloat(options.scale)) : options.scale
        } else if (options.outputScale !== undefined) {
            outputScale = typeof options.outputScale === 'string' ? (scaleMap[options.outputScale] ?? parseFloat(options.outputScale)) : options.outputScale
        }
    }

    outputScale = clampScale(outputScale) === 1.0 && outputScale !== 1 && outputScale !== '100%'
        ? 2.0
        : clampScale(outputScale)

    // Render LaTeX to SVG string in pure Node.js
    const svgString = convertLatexToSvg(latexExpr, outputScale)

    // Compute density: allow custom density override or scale-based (default 96 * outputScale)
    const requestedDensity = (options && typeof options === 'object' && options.density)
        ? Math.round(options.density)
        : Math.round(96 * outputScale)
    const density = Number.isFinite(requestedDensity)
        ? Math.min(Math.max(requestedDensity, 1), MAX_LATEX_DENSITY)
        : 192

    let sharpInstance = sharp(Buffer.from(svgString), {
        density,
        limitInputPixels: MAX_LATEX_OUTPUT_PIXELS
    })
    // check raster size before allocating it
    const metadata = await sharpInstance.metadata()
    if (metadata.width && metadata.height &&
        metadata.width * metadata.height > MAX_LATEX_OUTPUT_PIXELS) {
        throw new Error('[renderLatexToPng] Rendered image exceeds the pixel limit.')
    }

    // Optional background flattening (defaults to white for WhatsApp dark/light contrast)
    const isTransparent = options && typeof options === 'object' && (options.transparent || options.background === null)
    if (!isTransparent) {
        const bg = (options && typeof options === 'object' && options.background) ? options.background : { r: 255, g: 255, b: 255 }
        sharpInstance = sharpInstance.flatten({ background: bg })
    }

    const { data, info } = await sharpInstance.png().toBuffer({ resolveWithObject: true })

    return {
        buffer: data,
        width: info.width,
        height: info.height
    }
}

// Alias for convenience
const convertLatexToPng = renderLatexToPng

module.exports = {
    MAX_LATEX_INPUT_CHARS,
    MAX_LATEX_DENSITY,
    MAX_LATEX_SCALE,
    getMathJax,
    scaleMap,
    unsupportedCommands,
    convertLatexToSvg,
    renderLatexToPng,
    convertLatexToPng
}
