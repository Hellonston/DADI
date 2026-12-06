# Task: Mercado Público, find a tender and download its bases

Objective: from the supplier desktop (escritorio de proveedor), find a public tender (licitación), open its detail page (ficha) and download its bases.

Order of steps (each pass):
1. From the supplier desktop or the tender search page, search by keyword.
2. Open one published tender from the results.
3. Read the detail page: code, buyer, closing date, items.
4. Open the attachments ("Ver adjuntos") and download the bases file.

Passes:
- setup: the person logs in (never recorded as typed values, never seen by the agent). Ends on the supplier desktop.
- pass1: keyword "computadores", first published tender in the results.
- pass2: keyword "servicio de aseo", a different tender, with a region filter if the page offers one.
- error1: search an invalid tender code ("0000-00-XX00"), and a date range that ends before it starts if the form allows it. Evidence: the empty result or the validation message.

Evidence of success: the detail page shows the tender code and name, and actions.jsonl has a `download` action for the bases.

Never: submit an offer, ask a question in the forum, or press any "Enviar", "Ofertar" or "Confirmar" button.
