# Trato ARM (by Buzz)

Servidor de la **fase 1a**: recibe mensajes de WhatsApp, los guarda por marca en Supabase y un agente de IA responde usando la informacion cargada de cada marca. Si no sabe algo, o el cliente quiere reservar o pagar, **pasa la conversacion a una persona**.

Todavia **no** cobra, no hace difusiones y no conecta Instagram ni TikTok.

## Como funciona

```
Meta (WhatsApp) -> POST /webhooks/whatsapp -> valida firma -> guarda mensaje (sin duplicados)
                                                         -> cola (pg-boss) -> agente (Claude) -> responde por WhatsApp
```

- Un solo webhook para todas las marcas; la marca se identifica por el `phone_number_id`.
- El agente solo usa la informacion de `knowledge_chunks` de su marca. No tiene herramientas para dar descuentos ni cobrar.
- Los tokens de WhatsApp se guardan **cifrados** (AES-256-GCM) y solo el servidor los lee.
- Tope diario de tokens por marca (`MAX_TOKENS_PER_BRAND_DAY`): al superarlo, pasa a una persona.

## Base de datos (Supabase)

Ejecuta en orden, en el SQL Editor (o con la CLI de Supabase):

1. `supabase/migrations/20261227000001_schema.sql`
2. `supabase/migrations/20261227000002_fase1a.sql`

La segunda es segura de repetir. Crea las marcas `yemaya` y `masig` con su pipeline.

## Variables de entorno

Ver `.env.example`. En Railway se cargan en **Variables**. Nunca subas un `.env` a GitHub.

| Variable | Para que |
|---|---|
| `DATABASE_URL` | Cadena del **Session pooler** de Supabase (puerto 5432) |
| `META_APP_SECRET` | Secreto de la app de Meta, valida la firma de cada webhook |
| `WA_VERIFY_TOKEN` | Texto que tu inventas; Meta lo usa al registrar el webhook |
| `ENCRYPTION_KEY` | 32 bytes en base64, cifra los tokens de WhatsApp |
| `ANTHROPIC_API_KEY` | Clave de Anthropic (con tope de gasto en su consola) |
| `ANTHROPIC_MODEL` | Por defecto `claude-sonnet-5-5` |
| `WA_DRY_RUN` | `true` no envia nada a Meta, solo registra la respuesta |
| `WA_API_VERSION` | Version de la API de Meta (verifica la vigente en su documentacion) |
| `MAX_TOKENS_PER_BRAND_DAY` | Tope diario de tokens por marca |

## Probar en tu computadora (sin Meta)

```bash
npm install
cp .env.example .env      # completa DATABASE_URL, ENCRYPTION_KEY, ANTHROPIC_API_KEY, META_APP_SECRET, WA_VERIFY_TOKEN
set -a; source .env; set +a

# 1. Registrar un numero de prueba para la marca (el token va por variable, no por argumento)
WA_TOKEN=cualquier-cosa npm run add-whatsapp -- yemaya 111111 "" "+51 000 000 000"

# 2. Cargar informacion de la marca (bloques separados por una linea en blanco)
npm run add-knowledge -- yemaya tarifas ./tarifas.md --reemplazar

# 3. Levantar el servidor y mandar un mensaje simulado
npm run dev
npm run simulate -- 111111 51999999999 "Hola, cuanto cuesta una habitacion?"
```

Con `WA_DRY_RUN=true` veras la respuesta del agente en la consola y en la tabla `messages`.

## Conectar WhatsApp de verdad

1. En tu app de Meta, producto WhatsApp: **Webhook** con URL `https://TU-DOMINIO/webhooks/whatsapp` y el `WA_VERIFY_TOKEN`. Suscribe el campo `messages`.
2. Registra el numero real: `WA_TOKEN=... npm run add-whatsapp -- yemaya <phone_number_id> <waba_id> "<telefono>"`.
3. Pasa `WA_DRY_RUN=false`.

## Despliegue en Railway

- Build: `npm run build`  ·  Start: `npm start`  ·  Node 20 o superior.
- Carga las variables y expone el puerto (`PORT` lo pone Railway).
- Comprobacion de salud: `GET /health`.

## Pendiente (siguientes fases)

Transcripcion de audios, lectura de comprobantes, cobro (Mercado Pago u otra pasarela), difusiones con plantillas, Instagram/Messenger/TikTok, panel web conectado a esta base.

## Pruebas

```bash
npm run typecheck
npm test
```
