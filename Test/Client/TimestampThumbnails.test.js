import { beforeEach, describe, expect, it, vi } from 'vitest';

let TimestampThumbnails;

function createMarkerRow() {
    return {
        baseItemRow : () => ({ mediaItem : () => ({ metadataId : 10 }) }),
        endTime : () => 20000,
        markerId : () => 1,
        row : () => document.createElement('tr'),
        startTime : () => 10000,
    };
}

/**
 * @param {HTMLImageElement} thumb
 * @param {number} width
 * @param {number} height */
function setNaturalSize(thumb, width, height) {
    Object.defineProperty(thumb, 'naturalWidth', { configurable : true, value : width });
    Object.defineProperty(thumb, 'naturalHeight', { configurable : true, value : height });
}

async function loadTimestampThumbnailsModule() {
    vi.resetModules();
    vi.doMock('../../Client/Script/AnimationHelpers.js', () => ({
        slideDown : (_element, _height, _options, callback) => {
            callback?.();
            return Promise.resolve();
        },
        slideUp : (_element, _options, callback) => {
            callback?.();
            return Promise.resolve();
        },
    }));
    vi.doMock('../../Client/Script/ButtonCreator.js', () => ({
        default : {
            dynamicButton : () => document.createElement('div'),
            iconButton : () => document.createElement('div'),
            setIcon : vi.fn(),
            setText : vi.fn(),
        },
    }));
    vi.doMock('../../Client/Script/ClientSettings.js', () => ({
        ClientSettings : {
            autoLoadThumbnails : () => false,
            collapseThumbnails : () => false,
        },
    }));
    vi.doMock('../../Client/Script/WindowResizeEventHandler.js', () => ({
        isSmallScreen : () => false,
    }));
    vi.doMock('../../Client/Script/Tooltip.js', () => ({
        default : {
            removeTooltip : vi.fn(),
            setText : vi.fn(),
            setTooltip : vi.fn(),
        },
    }));

    ({ TimestampThumbnails } = await import('../../Client/Script/MarkerTable/TimestampThumbnails.js'));
}

describe('TimestampThumbnails', () => {
    beforeEach(async () => {
        document.body.innerHTML = '';
        await loadTimestampThumbnailsModule();
    });

    it('keeps a failed thumbnail in its error state after resizing the error placeholder', () => {
        const thumbnails = new TimestampThumbnails(createMarkerRow(), true /*forEdit*/);
        const start = thumbnails.buildThumbnail(false);
        const end = thumbnails.buildThumbnail(true);

        // The end thumbnail fails first, falling back to the default-sized error SVG.
        end.dispatchEvent(new Event('error'));
        expect(end.src).toMatch(/\/t\/-1\/135\.svg$/);

        // The start thumbnail then loads, which resizes the error placeholder to match.
        setNaturalSize(start, 320, 180);
        start.dispatchEvent(new Event('load'));
        expect(end.src).toMatch(/\/t\/-1\/135\.svg$/);

        // When the resized placeholder loads, it should still be treated as an error thumbnail,
        // so its own (unexpected) dimensions shouldn't be used as the cached error thumbnail height.
        setNaturalSize(end, 240, 100);
        end.dispatchEvent(new Event('load'));
        expect(end.getAttribute('height')).toBe('0');

        start.src = 't/10/99999';
        start.dispatchEvent(new Event('error'));
        expect(start.src).toMatch(/\/t\/-1\/135\.svg$/);
    });
});
