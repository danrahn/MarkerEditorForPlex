import { ContextualLog } from '/Shared/ConsoleLog.js';

import { $div, $svg } from './HtmlHelpers.js';

/** @typedef {!import('./Icons').IconKeys} IconKeys */
/** @typedef {!import('./ThemeColors').ThemeColorKeys} ThemeColorKeys */

const Log = ContextualLog.Create('SVGCache');

/**
 * Subset of attributes that we expect might be set on an SVG
 * TODO: title/desc on icons for a11y. aria labels too, but that's a project-wide issue.
 * @typedef {{
 *      id?: string,
 *      class?: string,
 *      width?: number,
 *      height?: number }} SVGAttributes
 * */

/**
 * Placeholder node to clone and return when we don't have
 * a particular SVG icon cached.
 * @type {SVGElement} */
let staticPlaceholder;

/**
 * Retrieve the placeholder SVG element. It's only a method because
 * adding HTML builders to the top-level scope causes my bad test infra
 * to fail attempting to call document.createElementNS */
function getPlaceholder() {
    return staticPlaceholder ??= $svg({
        viewBox : `0 0 16 16`,
        xmlns : 'http://www.w3.org/2000/svg',
        x : 0,
        y : 0
    });
}

/**
 * Cache of all icon's that we've retrieved to avoid asking the server
 * for the same icon over and over.
 * @type {Map<string, SVGElement>} */
const svgCache = new Map();

/**
 * Keeps track of in-progress requests so when we e.g. add 100 expand/collapse arrows
 * at the same time, we only ask the server for it once.
 * @type {Map<string, Promise<void>>} */
const svgFetchMap = new Map();

/**
 * Sets the cached SVG element for the given icon, given the raw XML for the icon.
 * Throws if the data isn't an SVG element.
 * @param {string} iconName
 * @param {string} svgString */
function setCache(iconName, svgString) {
    const svg = $div(0, svgString, 0, { rawHtml : true }).firstChild;
    if (!(svg instanceof SVGElement)) {
        throw new Error(`Response for "${iconName}" was not an SVG`);
    }

    svgCache.set(iconName, svg);
}

/**
 * Set attributes on the SVG element.
 * @param {SVGElement} svg
 * @param {keyof ThemeColorKeys} color
 * @param {SVGAttributes} attributes
 * @param {SVGElement} placeholder */
function setSvgAttributes(svg, color, attributes={}) {
    for (const [attribute, value] of Object.entries(attributes)) {
        switch (attribute) {
            case 'class':
                for (const className of value.split(' ')) {
                    svg.classList.add(className);
                }
                break;
            default:
                svg.setAttribute(attribute, value);
        }
    }

    // Static attributes that we always want to add
    svg.classList.add(`themeIcon${color}`);
    svg.setAttribute('role', 'img');
}

/**
 * Retrieve the raw SVG data, cache it, and replace the placeholder
 * with the real data.
 * @param {keyof Icons} iconName
 * @param {keyof ThemeColorKeys} color
 * @param {SVGAttributes} attributes
 * @param {SVGElement} [placeholder] */
async function getSvgAsync(iconName, color, attributes, placeholder) {
    Log.assert(!svgCache.has(iconName), `We should only be asking the server for data if it's not cached.`);

    /**
     * Intercept attribute changes on the placeholder so we can
     * apply them to the real SVG once it's loaded.
     * @type {MutationCallback} */
    const mutationCallback = mutationList => {
        for (const mutation of mutationList) {
            const newValue = mutation.target.getAttribute(mutation.attributeName);
            Log.verbose(`Placeholder attribute changed: ${mutation.attributeName}=${newValue}`);
            attributes[mutation.attributeName] = newValue;
        }
    };

    const observer = new MutationObserver(mutationCallback);
    observer.observe(placeholder, { attributes : true });

    if (svgFetchMap.get(iconName)) {
        Log.tmi(`Already requesting data for "${iconName}", waiting...`);
    } else {
        // Remove the entry whether or not the request succeeds, so a failed request can be retried later.
        svgFetchMap.set(iconName, fetch(`i/${iconName}.svg`, { headers : { accept : 'image/svg+xml' } }).then(async r => {
            if (!r.ok) {
                throw new Error(`Server returned ${r.status}`);
            }

            const data = await r.text();
            Log.verbose(`Got SVG data for "${iconName}", caching it.`);
            setCache(iconName, data);
        }).finally(() => svgFetchMap.delete(iconName)));
    }

    try {
        await svgFetchMap.get(iconName);
    } catch (ex) {
        Log.error(ex.message, `Failed to get SVG icon for ${iconName}. Keeping placeholder`);
        return;
    } finally {
        observer.disconnect();
    }

    const svg = svgCache.get(iconName).cloneNode(true /*deep*/);
    setSvgAttributes(svg, color, attributes, placeholder);

    placeholder?.replaceWith(svg);
}

/**
 * Retrieves the SVG icon with the given name.
 * If the SVG isn't cached, returns a placeholder icon that
 * will be replaced once the data is retrieved.
 *
 * NOTE: This means that you shouldn't immediately attach any
 *       listeners/additional properties to the element that is
 *       returned. Instead, a wrapper around this element should
 *       be used for any event/dynamic handling.
 * @param {keyof IconKeys} iconName
 * @param {keyof ThemeColorKeys} color
 * @param {SVGAttributes} attributes
 * @returns {SVGElement} */
export function getSvgIcon(iconName, color, attributes={}) {
    if (svgCache.has(iconName)) {
        const svg = svgCache.get(iconName).cloneNode(true /*deep*/);
        setSvgAttributes(svg, color, attributes);
        return svg;
    }

    const placeholder = getPlaceholder().cloneNode();
    setSvgAttributes(placeholder, color, attributes);

    getSvgAsync(iconName, color, attributes, placeholder);
    return placeholder;
}
