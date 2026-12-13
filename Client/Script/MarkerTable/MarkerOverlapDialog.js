import { $append, $div, $divHolder, $h, $hr, $span, $table, $tbody, $thead } from '../HtmlHelpers.js';
import { msToHms, plural } from '../Common.js';

import { BulkMarkerResolveType } from '/Shared/PlexTypes.js';
import ButtonCreator from '../ButtonCreator.js';
import { markerTypeName } from '/Shared/MarkerType.js';
import Overlay from '../Overlay.js';
import { TableElements } from './TableElements.js';

/** @typedef {!import('/Shared/PlexTypes').MarkerData} MarkerData */

/**
 * Ask the user what to do with a new or edited marker that overlaps existing markers: go back to editing
 * the marker, merge the overlapping markers into a single marker, or overwrite the existing markers.
 * Going back, pressing Escape, or otherwise dismissing the dialog returns focus to `focusBack`.
 * @param {MarkerData[]} overlapping The existing markers that overlap the new/edited marker.
 * @param {boolean} isAdd Whether a new marker is being added, as opposed to an existing marker being edited.
 * @param {HTMLElement} focusBack The element to set focus to once the dialog is dismissed.
 * @returns {Promise<number?>} The `BulkMarkerResolveType` to use (Merge or Overwrite),
 *                             or null if the user wants to go back to editing the marker. */
export function resolveMarkerOverlap(overlapping, isAdd, focusBack) {
    return new Promise(resolve => {
        /** @param {number?} resolveType */
        const choose = resolveType => {
            // Resolve before dismissing, since dismissing resolves with null.
            resolve(resolveType);
            Overlay.dismiss();
        };

        const markers = plural(overlapping.length, 'existing marker');
        const single = overlapping.length === 1;
        const others = `overlapping marker${single ? '' : 's'}`;
        const table = $append($table({ class : 'markerTable markerOverlapTable' }),
            $thead(TableElements.rawTableRow(
                TableElements.centeredColumn('Type'),
                TableElements.timeColumn('Start Time'),
                TableElements.timeColumn('End Time'))),
            $append($tbody(), ...overlapping.map(marker => TableElements.rawTableRow(
                TableElements.centeredColumn(markerTypeName(marker.markerType)),
                TableElements.timeColumn(msToHms(marker.start)),
                TableElements.timeColumn(msToHms(marker.end))))));

        const goBack = ButtonCreator.textButton('Go Back', () => choose(null),
            { class : 'overlayButton', tooltip : `Keep ${isAdd ? 'adding' : 'editing'} this marker without saving it` });
        const container = $div({ class : 'overlayDiv markerOverlapDialog' });
        $append(container,
            $h(2, 'Marker Overlap'),
            $hr(),
            $span(`This marker overlaps ${markers}:`),
            table,
            $span(`Merge ${single ? 'both' : 'all of them'} into a single marker, or overwrite (delete) the ${others}?`),
            $divHolder({ class : 'markerOverlapButtons' },
                ButtonCreator.textButton('Merge', () => choose(BulkMarkerResolveType.Merge), {
                    class : 'overlayButton greenOnHover',
                    tooltip : isAdd ?
                        'Expand the existing marker to include this one' :
                        `Expand this marker to include the ${others}`,
                }),
                ButtonCreator.textButton('Overwrite', () => choose(BulkMarkerResolveType.Overwrite), {
                    class : 'overlayButton redOnHover',
                    tooltip : `Delete the ${others}`,
                }),
                goBack));

        Overlay.build({
            dismissible : true,
            focusBack : focusBack,
            onDismiss : () => resolve(null),
            setup : { fn : () => goBack.focus() },
        }, container);
    });
}
