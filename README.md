# VT Leads — Conector WhatsApp Azul SDR (Bruna IA SDR)

Conector leve em Node.js + Baileys (**100% somente leitura**) que observa as fichas de leads enviadas pela **Bruna IA SDR (Azul Empreendimentos)** no seu WhatsApp e cadastra/atualiza automaticamente no **VT Leads**.

- **Não envia nenhuma mensagem** no WhatsApp.
- **Ignora grupos, status e conversas comuns** (só processa mensagens no formato da Bruna IA SDR com `Nome:` e `Telefone:`).
- Suporta **duas formas de salvar a sessão do QR Code**:
  - `file`: pasta local `./auth_session` (prático para rodar no notebook).
  - `postgres`: tabela `whatsapp_auth_state` no **Supabase** (obrigatório para hospedar grátis no **Render**, onde o disco é temporário).

---

## 1) Publicar o backend atualizado do VT Leads na Vercel

Antes de tudo, o backend em `crm-leads/backend` precisa estar publicado com o novo endpoint `/api/webhooks/azul-sdr`:

```powershell
cd "c:\Users\Vagner Tudisco\chatbot\crm-leads\backend"
npx vercel --prod
```

*(O frontend em `crm-leads/frontend` também recebeu melhoria no botão `🤖 Automação` para listar qualquer empreendimento da Azul.)*

---

## 2) Testar agora no seu notebook (Windows)

```powershell
cd "c:\Users\Vagner Tudisco\chatbot\crm-leads\whatsapp-listener"
npm start
```

1. Escaneie o QR Code no terminal **ou** abra `http://localhost:3000/qr` no navegador e leia com o WhatsApp do seu iPhone (*Configurações → Dispositivos conectados → Conectar dispositivo*).
2. Assim que aparecer `✅ WhatsApp conectado`, qualquer ficha nova ou de retorno da **Bruna IA SDR** vai direto para o VT Leads.
3. Para testar sem esperar um lead real, você pode encaminhar uma ficha antiga da Bruna para a sua própria conversa ("Você") no WhatsApp.

---

## 3) Hospedar grátis 24h no Render (sem cartão)

1. Crie um repositório **privado** no GitHub contendo **somente esta pasta `whatsapp-listener`** (assim nenhuma credencial do restante do projeto vai para o GitHub).
2. Crie uma conta gratuita no [Render](https://render.com) (plano Hobby / Free — sem cartão) e conecte sua conta do GitHub.
3. Clique em **New → Web Service** e selecione o repositório criado:
   - **Runtime:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** `Free`
   - **Health Check Path:** `/health`
4. Em **Environment Variables**, adicione:
   - `AUTH_STORAGE` = `postgres`
   - `DATABASE_URL` = *(mesma URI `connectionURI` do Supabase em `crm-leads/backend/src/config/database.js`)*
   - `VT_LEADS_WEBHOOK_URL` = `https://backend-mu-opal-62.vercel.app/api/webhooks/azul-sdr`
   - `QR_ACCESS_TOKEN` = *(uma senha sua para proteger a tela `/qr`)*
5. Antes de escanear o QR Code no Render, pare o `npm start` do notebook (`Ctrl+C`) para não dar conflito de sessão duplicada.
6. Após o deploy, abra `https://SEU-SERVICO.onrender.com/qr?token=SUA_SENHA` e escaneie o QR Code no iPhone.
7. Para o plano gratuito do Render **não dormir após 15 min sem tráfego**, crie um monitor gratuito no **UptimeRobot** ou **cron-job.org** fazendo um `GET` a cada **10 minutos** em:
   `https://SEU-SERVICO.onrender.com/health`
