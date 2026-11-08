import { afterEach, vi } from 'vitest';

const noop = () => {};

if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
        configurable : true,
        value : vi.fn().mockImplementation(query => ({
            matches : false,
            media : query,
            onchange : null,
            addEventListener : noop,
            removeEventListener : noop,
            addListener : noop,
            removeListener : noop,
            dispatchEvent : () => false,
        })),
    });
}

afterEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
});
