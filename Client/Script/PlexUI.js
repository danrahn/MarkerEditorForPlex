import { $, $$, $br, $clear, $div, $option, $textSpan } from './HtmlHelpers.js';
import { clickOnEnterCallback } from './Common.js';
import { ContextualLog } from '/Shared/ConsoleLog.js';

import { FilterSettings, SortConditions, SortOrder } from './FilterDialog.js';
import { MovieResultRow, ResultRow, SectionOptionsResultRow, ShowResultRow } from 'ResultRow';
import { UISection, UISections } from './ResultSections.js';
import { Attributes } from './DataAttributes.js';
import { ClientSettings } from './ClientSettings.js';
import { CustomEvents } from './CustomEvents.js';
import Overlay from './Overlay.js';
import { PlexClientState } from './PlexClientState.js';
import { PurgedMarkers } from './PurgedMarkerManager.js';
import { SectionType } from '/Shared/PlexTypes.js';

/** @typedef {!import('/Shared/PlexTypes').LibrarySection} LibrarySection */
/** @typedef {!import('/Shared/PlexTypes').ShowData} ShowData */
/** @typedef {!import('./ClientDataExtensions').ClientMovieData} ClientMovieData */


const BaseLog = ContextualLog.Create('PlexUI');

/**
 * OR-able modifier states
 * @enum */
const Modifiers = {
    /**@readonly*/ None  : 0,
    /**@readonly*/ Ctrl  : 1,
    /**@readonly*/ Alt   : 2,
    /**@readonly*/ Shift : 4,
};

/**
 * INPUT types that don't accept text, so global shortcuts can still apply when they're focused. */
const NonTextInputTypes = new Set(['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit']);

/**
 * The singleton UI instance
 * @type {PlexUIManager}
 * @readonly */ // Externally readonly
let Instance;

/**
 * Handles UI interactions of the application, including
 * setting up search/dropdown listeners, and building show/season/episode result rows.
 */
class PlexUIManager {

    /** The library selection dropdown.
     * @type {HTMLSelectElement} */
    #dropdown = $('#libraries');

    /**
     * The show search box.
     * @type {HTMLInputElement} */
    #searchBox = $('#search');

    /**
     * The last value we searched for, used to ensure
     * we don't reparse thing on null input (e.g. alt key down)
     * @type {string} */
    #lastSearch = null;

    /**
     * The container that encapsulates the three result groups
     * @type {HTMLElement} */
    #searchContainer = $('#container');

    /**
     * timerID for the search timeout
     * @type {number} */
    #searchTimer;

    #lastSort = {
        by : SortConditions.Alphabetical,
        order : SortOrder.Ascending
    };

    /**
     * The top-level sectionOptions row above a list of shows or movies.
     * @type {SectionOptionsResultRow} */
    #sectionOptions;

    /**
     * Incremented every time the selected library changes, so a library
     * that finishes loading after a newer selection can be ignored.
     * @type {number} */
    #libraryChangeId = 0;

    /** Creates the singleton PlexUI for this session. */
    static CreateInstance() {
        if (Instance) {
            BaseLog.error('We should only have a single PlexUI instance!');
            return;
        }

        Instance = new PlexUIManager();
        window.addEventListener(CustomEvents.ClientSettingsApplied, PlexUIManager.OnSettingsApplied);
        window.addEventListener(CustomEvents.MarkerFilterApplied, PlexUIManager.OnFilterApplied);
        window.addEventListener(CustomEvents.PurgedMarkersChanged, PlexUIManager.OnPurgedMarkersFound);
    }

    /**
     * Callback invoked when settings are applied.
     * @param {CustomEvent} e A custom event whose `detail indicates whether a setting that
     * that affects the display of markers was changed, requiring the current view to be reset. */
    static OnSettingsApplied(e) {
        Instance?.onSettingsApplied(e.detail);
    }

    /**
     * Callback invoked when a new filter is applied. */
    static OnFilterApplied() {
        Instance?.onFilterApplied();
    }

    /**
     * Callback invoked when new purged markers are found, or purged markers are restored/ignored. */
    static OnPurgedMarkersFound() {
        Instance?.onPurgedMarkersFound();
    }

    /** Constructs a new PlexUI and begins listening for change events. */
    constructor() {
        if (Instance) {
            throw new Error(`Don't create a new PlexUI when the singleton already exists!`);
        }

        this.#dropdown.addEventListener('change', this.#libraryChanged.bind(this));
        this.#searchBox.addEventListener('keyup', this.#onSearchInput.bind(this));
        window.addEventListener('keyup', this.#globalShortcutHandler.bind(this));
    }

    /**
     * Determines whether the event target is input-like and should
     * be ignored by any global handlers.
     * @param {KeyboardEvent} e */
    #inInput(e) {
        const tag = e.target.tagName;
        return tag === 'TEXTAREA' || tag === 'SELECT' || !!e.target.isContentEditable
            || (tag === 'INPUT' && !NonTextInputTypes.has(e.target.type));
    }

    /**
     * @param {HTMLElement} element */
    #isHidden(element) {
        return element.offsetParent === null;
    }

    /**
     * @param {KeyboardEvent} e */
    #modifiers(e) {
        return (e.altKey << 2 | e.shiftKey << 1 | e.ctrlKey);
    }

    /**
     * Sets up some global shortcuts to help with navigation.
     * @param {KeyboardEvent} e */
    #globalShortcutHandler(e) {
        if (this.#inInput(e)) {
            return;
        }

        const modifiers = this.#modifiers(e);
        switch (e.key) {
            case '/':
                if (modifiers === Modifiers.None && !this.#isHidden(this.#searchBox)) {
                    this.#searchBox.focus();
                }
                break;
            default:
                break;
        }
    }

    /**
     * Populate the library selection dropdown with the items retrieved from the database.
     * If only a single library is returned, automatically select it.
     * @param {LibrarySection[]} libraries List of libraries found in the database. */
    init(libraries) {
        $clear(this.#dropdown);
        if (libraries.length < 1) {
            Overlay.show('No Movie/TV libraries found in the database.');
            return;
        }

        this.#dropdown.appendChild($option('Select a library to parse', '-1', { [Attributes.LibraryType] : '-1' }));
        const savedSection = ClientSettings.lastSection();

        // We might not find the section if we're using a different database or the library was deleted.
        let lastSectionExists = false;
        for (const library of libraries) {
            lastSectionExists ||= library.id === savedSection;
            this.#dropdown.appendChild($option(library.name, library.id, { [Attributes.LibraryType] : library.type }));
        }

        if (savedSection !== -1 && !lastSectionExists) {
            BaseLog.info(`Found a cached library section (${savedSection}), but it doesn't exist anymore!`);
        }

        // Select a library automatically if there's only one TV show library
        // or we have an existing cached library section.
        const preSelect = libraries.length === 1 ? libraries[0].id : lastSectionExists ? savedSection : -1;
        if (preSelect !== -1) {
            this.#dropdown.value = preSelect;
            this.#libraryChanged();
        }
    }

    /**
     * Callback invoked when settings are applied.
     * @param {boolean} shouldResetView Whether a setting that affects the display of markers
     * was changed, requiring the current view to be reset. */
    onSettingsApplied(shouldResetView) {
        if (shouldResetView) {
            UISections.clearAllSections();
        }

        if (!this.#searchBox.classList.contains('hidden')) {
            this.#searchBox.value = '';
            this.#searchBox.focus();

            if (shouldResetView) {
                // Add back the initial section options/"click here to search" rows.
                this.#lastSearch = null;
                this.#noSearch();
            }
        }
    }

    async #libraryChanged() {
        const changeId = ++this.#libraryChangeId;
        this.#searchContainer.classList.add('hidden');
        this.#lastSearch = null;
        const section = parseInt(this.#dropdown.value);
        const libType = parseInt(this.#dropdown.childNodes[this.#dropdown.selectedIndex].getAttribute(Attributes.LibraryType));
        switch (libType) {
            case SectionType.Movie:
                this.#searchBox.placeholder = 'Search for a Movie...';
                break;
            case SectionType.TV:
                this.#searchBox.placeholder = 'Search for a Show...';
                break;
            case -1:
                // "Select a library"
                break;
            default:
                BaseLog.warn(`Unexpected library type ${libType}`);
                this.#searchBox.placeholder = 'Search for an item...';
                break;
        }

        await PlexClientState.setSection(section, libType);
        if (changeId !== this.#libraryChangeId) {
            // A different library was selected while we were waiting.
            return;
        }

        UISections.clearAllSections();
        if (isNaN(section) || section === -1) {
            // "Select a library" - there's nothing to search or show.
            return;
        }

        ClientSettings.setLastSection(section);
        this.#searchContainer.classList.remove('hidden');

        // The server looked for changes Plex made to this library when we loaded it, so ask for its latest purges
        // instead of using the ones we got the last time this library was loaded.
        PurgedMarkers.invalidateSection(section);

        if (ClientSettings.showExtendedMarkerInfo()) {
            // In this case, we should have pre-built our purge cache, so grab everything now so that
            // we don't have to 'Find Purged Markers' to hydrate the warning icons at the movie/show/season/episode level
            PurgedMarkers.findPurgedMarkers(true /*dryRun*/);
        }

        if (this.#searchBox.value.length > 0 || FilterSettings.hasFilter()) {
            this.#search(); // Restart any existing search in the new library
        } else {
            this.#noSearch();
        }
    }

    /**
     * Handle search box input. Invoke a search immediately if 'Enter' is pressed, otherwise
     * set a timeout to invoke a search after a quarter of a second has passed.
     * @this {PlexUIManager}
     * @param {KeyboardEvent} e */
    #onSearchInput(e) {
        // List of modifiers to ignore as input, take from
        // https://developer.mozilla.org/en-US/docs/Web/API/KeyboardEvent/key/Key_Values (and Tab).
        // Check these before clearing the timer so releasing a modifier doesn't cancel a pending search.
        const modifiers = ['Alt', 'AltGraph', 'CapsLock', 'Control', 'Fn', 'FnLock', 'Hyper', 'Meta',
            'NumLock', 'ScrollLock', 'Shift', 'Super', 'Symbol', 'SymbolLock', 'Tab'];
        if (modifiers.indexOf(e.key) !== -1) {
            return;
        }

        clearTimeout(this.#searchTimer);
        if (e.key === 'Enter') {
            this.#lastSearch = null; // Guarantee we reload things.
            return this.#search();
        }

        if (this.#searchBox.value.length === 0) {
            // Only show all items if the user explicitly presses 'Enter'
            // on a blank query with no filter, otherwise clear the results.
            if (this.#lastSearch?.length !== 0 && !FilterSettings.hasFilter()) {
                // Previous search was deleted, and we have no filter. Go to default state,
                // not loading any results. Reset the last search so the same query can be
                // searched again, and don't rebuild the landing page if it's already showing.
                this.#lastSearch = null;
                if (!$$('.noSearchRow', UISections.getSection(UISection.MoviesOrShows))) {
                    UISections.clearAllSections();
                    this.#noSearch();
                }

                return;
            } else if (!FilterSettings.hasFilter()) {
                // Last search _was_ empty, but 'enter' wasn't pressed, so don't do anything.
                return;
            }

            // Otherwise, we have a filter and our previous search wasn't empty,
            // so set our regular timer for a filtered search of all items.
        }

        this.#searchTimer = setTimeout(this.#search.bind(this), 250);
    }

    /** Initiate a search to the database for shows. */
    #search(forFilterReapply=false, newSort=false) {
        if (!forFilterReapply && this.#searchBox.value === this.#lastSearch) {
            return;
        }

        this.#lastSearch = this.#searchBox.value;

        // If we're adjusting the list due to a filter change, we
        // don't want to reapply the search itself, just decide what
        // items we want to display, unless the sort order has changed.
        if (!forFilterReapply || (newSort && UISections.sectionVisible(UISection.MoviesOrShows))) {

            // Remove any existing show/season/marker data
            UISections.clearAllSections();

            PlexClientState.search(this.#searchBox.value);

            UISections.clearAndShowSections(UISection.MoviesOrShows);
        } else {
            // Clear the section, but don't show it
            UISections.clearSections(UISection.MoviesOrShows);
        }

        switch (PlexClientState.activeSectionType()) {
            case SectionType.Movie:
                this.#searchMovies();
                break;
            case SectionType.TV:
                this.#searchShows(forFilterReapply);
                break;
            default:
                BaseLog.error(`Attempting to search with an invalid section type.`);
                break;
        }
    }

    /**
     * Add a "landing page" for a library, including the main section options row,
     * and a description row explaining how to narrow things down. */
    #noSearch() {
        const itemList = UISections.getSection(UISection.MoviesOrShows);
        this.#sectionOptions = new SectionOptionsResultRow();
        itemList.appendChild(this.#sectionOptions.buildRow());
        itemList.appendChild(this.noResultsBecauseNoSearchRow());
    }

    #searchMovies() {
        const movieList = UISections.getSection(UISection.MoviesOrShows);
        this.#sectionOptions = new SectionOptionsResultRow();
        movieList.appendChild(this.#sectionOptions.buildRow());

        /** @type {ClientMovieData[]} */
        const searchResults = PlexClientState.getUnfilteredSearchResults();
        if (searchResults.length === 0) {
            movieList.appendChild($div({ class : 'topLevelResult movieResult' }, 'No results found.'));
            PlexClientState.setActiveSearchRows([]);
            return;
        }

        /** @type {MovieResultRow[]} */
        const filteredResults = [];
        const rowsLimit = 250; // Most systems should still be fine with this. Even 1000 might not be horrible, but play it safe.
        let nonFiltered = 0;
        let nextFilterIndex = 0;
        for (const movie of searchResults) {
            ++nextFilterIndex;
            if (!FilterSettings.shouldFilter(movie.markerBreakdown())) {
                ++nonFiltered;
                const newRow = new MovieResultRow(movie);
                filteredResults.push(newRow);
                movieList.appendChild(newRow.buildRow());
            }

            if (nonFiltered === rowsLimit) {
                break;
            }
        }

        if (nonFiltered === 0) {
            movieList.appendChild(ResultRow.NoResultsBecauseOfFilterRow());
        }

        if (searchResults.length > nextFilterIndex) {

            const loadTheRest = () => {
                const focusIndex = movieList.children.length - 1;
                movieList.removeChild(movieList.children[focusIndex]);
                for (const movie of searchResults.slice(nextFilterIndex)) {
                    if (!FilterSettings.shouldFilter(movie.markerBreakdown())) {
                        const newRow = new MovieResultRow(movie);
                        filteredResults.push(newRow);
                        movieList.appendChild(newRow.buildRow());
                    }
                }

                const firstNewRow = movieList.children[focusIndex];
                if (firstNewRow) {
                    $$('.tabbableRow', firstNewRow)?.focus();
                }
            };

            const text = $textSpan(`Results are limited to the top ${rowsLimit} items, ` +
            `click here to load up to ${searchResults.length - nextFilterIndex} more.`, $br(), $br(),
            `WARNING: loading too many rows might hang your browser page.`, $br());
            movieList.appendChild(
                $div(
                    { class : 'topLevelResult movieResult tabbableRow', tabindex : 0, style : 'text-align: center' },
                    text,
                    { click : loadTheRest,
                      keyup : clickOnEnterCallback }));
        }

        PlexClientState.setActiveSearchRows(filteredResults);
    }

    #searchShows(forFilterReapply=false) {
        if (!forFilterReapply) {
            // "Background" update, we don't want to wipe out the
            // current view if the user is viewing a show/season
            PlexClientState.clearActiveShow();
        }

        const showList = UISections.getSection(UISection.MoviesOrShows);
        this.#sectionOptions = new SectionOptionsResultRow();
        showList.appendChild(this.#sectionOptions.buildRow());

        /** @type {ShowData[]} */
        const searchResults = PlexClientState.getUnfilteredSearchResults();
        if (searchResults.length === 0) {
            showList.appendChild($div({ class : 'topLevelResult showResult' }, 'No results found.'));
            PlexClientState.setActiveSearchRows([]);
            return;
        }

        /** @type {ShowResultRow[]} */
        const filteredResults = [];
        for (const show of searchResults) {
            if (!FilterSettings.shouldFilter(show.markerBreakdown())) {
                const newRow = new ShowResultRow(show);
                filteredResults.push(newRow);
                showList.appendChild(newRow.buildRow());
            }
        }

        if (filteredResults.length === 0) {
            showList.appendChild(ResultRow.NoResultsBecauseOfFilterRow());
        }

        PlexClientState.setActiveSearchRows(filteredResults);
    }

    noResultsBecauseNoSearchRow() {
        return $div(
            { class : 'topLevelResult noSearchRow tabbableRow', tabindex : 0 },
            'Click here to load all items, or narrow things down with a filter or search above.',
            {
                click : /**@this {PlexUIManager}*/ function() {
                    this.#search();
                    const firstItem = PlexClientState.getActiveSearchRows()[0];
                    if (!firstItem) {
                        return;
                    }

                    if (firstItem instanceof MovieResultRow) {
                        firstItem.focus();
                    } else {
                        firstItem.html().focus();
                    }
                }.bind(this),
                keydown : clickOnEnterCallback
            }
        );
    }

    /**
     * Callback invoked when a new filter is applied. */
    onFilterApplied() {
        // Don't start a search if we don't have any existing items, unless
        // we're in the "start" page.
        const showingStartScreen = $$('.noSearchRow', UISections.getSection(UISection.MoviesOrShows));
        const newSort = FilterSettings.sortBy !== this.#lastSort.by || FilterSettings.sortOrder !== this.#lastSort.order;
        this.#lastSort.by = FilterSettings.sortBy;
        this.#lastSort.order = FilterSettings.sortOrder;
        if (PlexClientState.getUnfilteredSearchResults().length !== 0
            || showingStartScreen) {
            this.#search(!showingStartScreen /*forFilterReapply*/, newSort);
        }

        // onFilterApplied should probably live completely within PlexClientState,
        // or I need to set stricter boundaries on what goes there versus here, since
        // they both are UI-related.
        PlexClientState.onFilterApplied();
    }

    /**
     * Callback invoked when new purged markers are found. */
    onPurgedMarkersFound() {
        this.#sectionOptions?.updatePurgeDisplay();
    }
}

export { PlexUIManager, UISection, Instance as PlexUI };
