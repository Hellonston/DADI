# Task: SII, fee receipts (boletas de honorarios electrónicas)

Objective: see the fee receipts already issued, and fill a new fee receipt up to its preview, without issuing it.

Order of steps (each pass):
1. From "Servicios online" go to "Boletas de honorarios electrónicas", "Emisor de boleta de honorarios".
2. "Consultar boletas emitidas": pick a year and month, open the list, open one receipt if there is any.
3. "Emitir boleta de honorarios": fill the receiver RUT, the description of the services and the amount, choose who withholds the tax.
4. Go on only to the preview (vista previa). Stop there.

Passes:
- setup: the person logs in with RUT and Clave Tributaria or Clave Única (never recorded as typed values, never seen by the agent).
- pass1: current month in the query; receiver, description and amount chosen with the person.
- pass2: another month in the query; another receiver, description and amount.
- error1: a receiver RUT with a wrong check digit, then an empty amount. Evidence: the validation messages.

Evidence of success: the list of issued receipts loads, and the preview page shows the filled data.

Never: press the final "Emitir", "Firmar" or "Confirmar" button, or anything that asks for the password again. If unsure whether a button is final, stop and ask the person.
