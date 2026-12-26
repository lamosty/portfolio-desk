/** Preferences are browser-only and never write the Book. */
export function returnSelection(performance, storage) {
 let currency = 'EUR', window = 'start';
 try { currency = storage?.getItem('oml-return-currency') === 'USD' ? 'USD' : 'EUR'; window = storage?.getItem('oml-return-window') === 'year' ? 'year' : 'start'; } catch {}
 const selected = performance?.variants?.[currency]?.[window];
 return selected ? {...selected, variants:performance.variants, chosenStart:performance.chosenStart, selectedCurrency:currency, selectedWindow:window} : performance;
}
