import { beforeEach, describe, expect, it, vi } from 'vitest';

let FilterDialog;
let FilterSettings;
let CustomEvents;
let flashBackground;
let dismiss;

const LessThan = 0;
const Equals = 1;

async function loadFilterDialogModule() {
    vi.resetModules();
    flashBackground = vi.fn(() => Promise.resolve());
    dismiss = vi.fn();
    vi.doMock('../../Client/Script/AnimationHelpers.js', () => ({ flashBackground }));
    vi.doMock('../../Client/Script/Overlay.js', () => ({
        default : {
            build : (_options, html) => { document.body.appendChild(html); },
            dismiss : dismiss,
        },
    }));

    ({ FilterDialog, FilterSettings } = await import('../../Client/Script/FilterDialog.js'));
    ({ CustomEvents } = await import('../../Client/Script/CustomEvents.js'));
}

function showDialog() {
    const dialog = new FilterDialog(1);
    dialog.show(document.createElement('div'));
}

function setRow(type, condition, value) {
    document.querySelector(`#${type}MarkerFilterType`).value = condition;
    document.querySelector(`#${type}MarkerFilterValue`).value = value;
}

function clickApply() {
    const apply = [...document.querySelectorAll('.button')].find(b => b.textContent === 'Apply');
    apply.click();
}

describe('FilterDialog', () => {
    beforeEach(async () => {
        await loadFilterDialogModule();
    });

    it('does not change the filter when validation fails on the first row', () => {
        FilterSettings.introLimit = 0;
        FilterSettings.introCondition = Equals;
        const onApplied = vi.fn();
        window.addEventListener(CustomEvents.MarkerFilterApplied, onApplied);

        showDialog();
        setRow('Intro', LessThan, '0');
        clickApply();

        window.removeEventListener(CustomEvents.MarkerFilterApplied, onApplied);
        expect(flashBackground).toHaveBeenCalledTimes(1);
        expect(dismiss).not.toHaveBeenCalled();
        expect(onApplied).not.toHaveBeenCalled();
        expect(FilterSettings.introLimit).toBe(0);
        expect(FilterSettings.introCondition).toBe(Equals);
    });

    it('does not commit earlier valid rows when a later row is invalid', () => {
        showDialog();
        setRow('Intro', Equals, '2');
        setRow('Credits', LessThan, '0');
        clickApply();

        expect(flashBackground).toHaveBeenCalledTimes(1);
        expect(dismiss).not.toHaveBeenCalled();
        expect(FilterSettings.introLimit).toBe(-1);
        expect(FilterSettings.introCondition).toBe(0);
        expect(FilterSettings.creditsLimit).toBe(-1);
        expect(FilterSettings.creditsCondition).toBe(0);
    });

    it('commits every row once all rows are valid', () => {
        const onApplied = vi.fn();
        window.addEventListener(CustomEvents.MarkerFilterApplied, onApplied);

        showDialog();
        setRow('Intro', Equals, '2');
        setRow('Credits', LessThan, '1');
        clickApply();

        window.removeEventListener(CustomEvents.MarkerFilterApplied, onApplied);
        expect(flashBackground).not.toHaveBeenCalled();
        expect(dismiss).toHaveBeenCalledTimes(1);
        expect(onApplied).toHaveBeenCalledTimes(1);
        expect(FilterSettings.introLimit).toBe(2);
        expect(FilterSettings.introCondition).toBe(Equals);
        expect(FilterSettings.creditsLimit).toBe(1);
        expect(FilterSettings.creditsCondition).toBe(LessThan);
        expect(FilterSettings.adLimit).toBe(-1);
    });

    it('associates each filter row label with its select', () => {
        showDialog();
        for (const type of ['Intro', 'Credits', 'Ad']) {
            const label = [...document.querySelectorAll('label')].find(l => l.textContent.startsWith(`${type} markers`));
            expect(label.getAttribute('for')).toBe(`${type}MarkerFilterType`);
        }
    });
});
