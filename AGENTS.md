# Istruzioni per Agenti LLM (`finanze-pwa`)

## Architettura e Deploy Automatico (CI/CD)
Questo repository è **pubblico** e ha il deploy automatico attivo su **`main`** sia per il frontend sia per il backend:

- **Frontend (PWA statica):** `index.html`, `styles.css`, `js/**`, `sw.js`, `manifest.json` → deploy automatico su **GitHub Pages** a ogni push su `main`.
  - Quando modifichi file del frontend, aggiorna la versione cache in `sw.js` se necessario affinché i client ricevano subito gli asset aggiornati.
- **Backend (Google Apps Script):** `backend/Code.gs` e `backend/appsscript.json` → deploy automatico tramite GitHub Actions (`.github/workflows/deploy-apps-script.yml`) a ogni push su `main` che modifica `backend/**` (o manualmente tramite `workflow_dispatch`).
  - Il workflow valida la sintassi di `backend/Code.gs` e il manifest `backend/appsscript.json`, esegue `clasp push --force` e aggiorna lo **stesso deployment Web App** tramite `clasp update-deployment` (mantenendo invariato l'URL `/exec`).
  - **Non chiedere all'utente di fare copia-incolla manuale su Apps Script o di creare nuovi deployment**: per rilasciare modifiche al backend basta fare commit e push su `main` e verificare lo stato della run con:
    ```bash
    gh run list --workflow=deploy-apps-script.yml --limit 3
    ```

## Regole importanti
1. **Single Source of Truth:** `clasp push --force` sovrascrive l'intero progetto Apps Script con i file presenti in `backend/`. Tutte le modifiche devono passare da Git/GitHub.
2. **Validazione prima del push:** prima di fare commit su `backend/Code.gs`, verifica sempre la sintassi JavaScript (Node 22 rifiuta `node --check` su estensione `.gs`, usa `vm.Script`):
   ```bash
   node -e "const fs=require('fs'), vm=require('vm'); new vm.Script(fs.readFileSync('backend/Code.gs','utf8'), { filename: 'backend/Code.gs' }); console.log('OK');"
   ```
3. **Manifest `backend/appsscript.json`:** mantieni sempre `runtimeVersion: "V8"`, il servizio avanzato `Drive` (`v3`), `webapp.executeAs: "USER_DEPLOYING"` e `webapp.access: "ANYONE_ANONYMOUS"`.
4. **Sicurezza e Privacy:** il repository è **pubblico**. Non committare mai `.clasp.json`, `.clasprc.json`, token, chiavi API, script/deployment ID o file bancari (`.csv`, `.xlsx`, `.xls`). Tutti i segreti di deploy risiedono nei **GitHub Actions Secrets** (`CLASPRC_JSON`, `APPS_SCRIPT_ID`, `APPS_SCRIPT_DEPLOYMENT_ID`), e i segreti applicativi nelle **Script Properties** di Apps Script.
5. **Solo una nota su Google OAuth:** se in futuro il workflow dovesse fallire per scadenza/revoca del token OAuth in `CLASPRC_JSON`, l'utente può rigenerarlo rieseguendo `npx @google/clasp@3 login` sul proprio PC e aggiornando il secret `CLASPRC_JSON`.
