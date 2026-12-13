/**
 * Manages cached marker breakdown stats, used when extendedMarkerStats are disabled.
 */
class LegacyMarkerBreakdown {

    /**
     * Map of section IDs to a map of marker counts X to the number episodes that have X markers.
     * @type {Object.<number, Object.<number, number>} */
    static Cache = {};

    /**
     * Clear out the current cache, e.g. in preparation for a server restart. */
    static Clear() {
        LegacyMarkerBreakdown.Cache = {};
    }
}

export default LegacyMarkerBreakdown;
