import type { PromptTable } from "./table.ts";

export const es: PromptTable = {
  core: {
    unlock: {
      title: "Desbloquear billetera",
      description: "Verifica tu identidad para desbloquear la billetera",
    },
    create: {
      title: "Proteger billetera",
      description: "Verifica tu identidad para proteger la billetera con este dispositivo",
    },
    "export-mnemonic": {
      title: "Exportar frase de recuperación",
      description: "Verifica tu identidad para mostrar la frase de recuperación",
    },
    "export-private-key": {
      title: "Exportar clave privada",
      description: "Verifica tu identidad para exportar la clave privada",
    },
    "delete-wallet": {
      title: "Eliminar billetera",
      description: "Verifica tu identidad para eliminar esta billetera de este dispositivo",
    },
    "remove-private-key": {
      title: "Eliminar clave",
      description: "Verifica tu identidad para eliminar esta clave",
    },
    backup: {
      title: "Activar copia de seguridad en la nube",
      description: "Verifica tu identidad para activar la copia de seguridad en la nube",
    },
    "disable-backup": {
      title: "Desactivar copia de seguridad en la nube",
      description: "Verifica tu identidad para desactivar la copia de seguridad en la nube",
    },
    "manage-factors": {
      title: "Administrar métodos de desbloqueo",
      description: "Verifica tu identidad para cambiar cómo se desbloquea la billetera",
    },
    "app-lock": {
      title: "Bloqueo de la app",
      description: "Verifica tu identidad para cambiar el bloqueo de la app",
    },
    "enable-blind-signing": {
      title: "Permitir firma ciega",
      description:
        "Verifica tu identidad para permitir firmar solicitudes cuyo contenido la billetera no puede mostrar",
    },
    "disable-blind-signing": {
      title: "Desactivar firma ciega",
      description:
        "Verifica tu identidad para dejar de firmar solicitudes que la billetera no puede mostrar",
    },
    reset: {
      title: "Restablecer billetera",
      description:
        "Verifica que eres el dueño de este dispositivo para borrar todos los datos de la billetera en él",
    },
  },
  card: {
    "card-change-access": (cards) => ({
      title: "Cambiar código de acceso de la tarjeta",
      description: `Verifica tu identidad para cambiar el código de acceso de ${cards}`,
    }),
    "card-erase": (cards) => ({
      title: "Borrar la billetera de la tarjeta",
      description: `Verifica tu identidad para borrar la billetera de ${cards}`,
    }),
    "card-create": (cards) => ({
      title: "Crear billetera en tarjeta",
      description: `Verifica tu identidad para mover la billetera a ${cards}`,
    }),
    "card-transfer": (cards) => ({
      title: "Preparar tarjeta de miembro",
      description: `Verifica tu identidad para escribir la billetera en ${cards}`,
    }),
    "card-reseal": (cards) => ({
      title: "Resellar tarjeta",
      description: `Verifica tu identidad para establecer un nuevo código de acceso en ${cards}`,
    }),
    "card-forget-access": (cards) => ({
      title: "Olvidar código de acceso de la tarjeta",
      description: `Verifica tu identidad para eliminar el código de acceso guardado de ${cards}`,
    }),
    "card-add": () => ({
      title: "Añadir billetera de tarjeta",
      description:
        "Verifica tu identidad para añadir a este dispositivo la billetera de una tarjeta",
    }),
  },
  hardware: {
    "hardware-pair": (device) => ({
      title: `Vincular ${device}`,
      description: `Verifica tu identidad para vincular este ${device}: sus claves públicas quedan fijadas`,
    }),
    "hardware-accounts": (device, g) => ({
      title: `Obtener claves de ${device}`,
      description: `Verifica tu identidad para obtener de este ${device} las claves públicas de la cuenta ${g}`,
    }),
  },
  exportAccount: {
    title: "Conectar billetera de solo lectura",
    share: (g) => `Compartir las claves públicas de la cuenta ${g}; nunca una clave privada`,
    unconfirmed: (path) =>
      `⚠ Sin confirmar en el dispositivo: primero comprueba en el dispositivo una dirección de esta cuenta: ${path}`,
    evmAccount: (path) => `EVM: las direcciones de todas las cuentas de esta billetera (${path})`,
    leaf: (family, g, path) => `Dirección ${family} de la cuenta ${g} (${path})`,
    btcAccount: (template, network, g, path) =>
      `Bitcoin ${template} en ${network}: todas las direcciones de la cuenta ${g} (${path})`,
    btcTemplate: {
      "btc.bip44": "Legacy (BIP-44)",
      "btc.bip49": "SegWit anidado (BIP-49)",
      "btc.bip84": "SegWit nativo (BIP-84)",
      "btc.bip86": "Taproot (BIP-86)",
    },
  },
  backupPassword: {
    choose: "Elige una contraseña para la copia en la nube",
    again: "Vuelve a introducir la contraseña",
    mismatch: "Las contraseñas no coinciden: elige una contraseña para la copia en la nube",
    short: "Usa al menos 12 caracteres: elige una contraseña para la copia en la nube",
    enter: "Introduce la contraseña de la copia en la nube",
  },
  backupCredentialName: "Clave de copia en la nube",
  sessionApprovalCode: (code) => `Escribe ${code} abajo para aprobar estos límites`,
  chain: {
    titles: {
      transfer: "Confirmar transferencia",
      approve: "Confirmar aprobación",
      "contract-call": "Confirmar llamada al contrato",
      swap: "Confirmar intercambio",
      message: "Confirmar firma",
      authorization: "Confirmar autorización de la cuenta",
      batch: "Confirmar lote",
      stake: "Confirmar staking",
      bridge: "Confirmar puente",
      payout: "Confirmar pago",
    },
    blindTitle: "Confirmar firma ciega",
    blindBytes:
      "La billetera no puede mostrar lo que firmas. Firma solo si confías plenamente en la app.",
    textHazard: {
      "digest-length":
        "Este mensaje de 32 bytes podría ser un hash: firmarlo puede autorizar cualquier cosa que el hash comprometa",
      "hidden-characters":
        "Este texto contiene caracteres ocultos o que alteran el orden (se muestran como �); lo que lees puede no ser lo que se firma",
      "encoded-bytes":
        "Este texto codifica bytes sin procesar; la billetera no puede ver qué autorizan",
    },
    bytesData: (hex) => `Datos ${hex}`,
    bytesLength: (bytes) => `${bytes} bytes`,
    otherOutflows: "Puede haber otras salidas",
    unverifiedEffects: "La billetera no puede verificar qué hace esta llamada",
    externalInputs: "Incluye entradas de otros firmantes; la comisión no se puede verificar",
    solanaPrograms: (ids) => `Llamadas a programas que la billetera no puede decodificar: ${ids}`,
    solanaProgramsWarning:
      "Estos programas pueden mover activos de las cuentas de esta transacción",
    solanaLookupTable:
      "Una cuenta se carga de una tabla de direcciones no verificable por el dispositivo",
    programAuthority: (program, sol) =>
      sol
        ? `El programa ${program} recibe la firma de esta cuenta: puede mover TODO el SOL de esta cuenta`
        : `El programa ${program} recibe la firma de esta cuenta`,
    programAuthorityAccounts: (program, items) =>
      `El programa ${program} puede actuar con la autoridad de esta cuenta sobre: ${items.join("; ")}`,
    programAuthorityYours: (symbol, address) => `tu cuenta de ${symbol} ${address}`,
    programAuthorityMaybeYours: (address) => `${address} (puede ser tuya)`,
    programAuthorityUnbounded: (program) =>
      `El programa ${program} recibe la firma de esta cuenta y puede llegar a cuentas que la billetera no puede enumerar`,
    tokenFunction: (symbol, address) =>
      `Una función no reconocida del token ${symbol} ${address} puede mover este token`,
    accountCode: "Ejecuta el código propio de esta cuenta con plena autoridad",
    callContract: (address, selector) => `Llamar al contrato ${address}, función ${selector}`,
    deployContract: (address) => `Desplegar el contrato ${address}`,
    signInTitle: "Confirmar inicio de sesión",
    signInTo: (domain) => `Iniciar sesión en ${domain}`,
    signInAccount: (address) => `Cuenta ${address}`,
    signInUri: (uri) => `URI ${uri}`,
    signInMalformed: "Parece una solicitud de inicio de sesión, pero no es válida",
    messageHeading: "Mensaje:",
    omitted: (count) => `… ${count} caracteres más no se muestran`,
    typedApp: (name) => `App: ${name}`,
    typedContract: (address) => `Contrato verificador ${address}`,
    typedType: (name) => `Tipo: ${name}`,
    typedUnverified: "La billetera no puede verificar qué autoriza esta firma",
    typedField: (path, value) => `${path} = ${value}`,
    typedCommitment:
      "Firma un hash o bytes sin procesar; la billetera no puede ver qué comprometen",
    typedVariant:
      "La billetera reconoce este tipo de firma, pero no esta forma; puede autorizar el movimiento de activos",
    typedOversize: "Estos datos tipados son demasiado grandes para mostrarlos completos",
    orderGive: (amount) => `Entregar ${amount}`,
    orderReceive: (recipient, amount) => `${recipient} recibe ${amount}`,
    anyTokenOf: (token) => `cualquier token de ${token}`,
    tokenInSet: (token, root) => `un token de ${token} del conjunto con raíz Merkle ${root}`,
    zoneRestriction: (zone) => `La zona ${zone} puede restringir o cancelar esta orden`,
    moreItems: (count) => `… ${count} elementos más no se muestran`,
    moreLines: (count) => `… ${count} líneas más no se muestran`,
    orderHeader: (name, maker) => `Orden de ${name} de ${maker}`,
    orderGiveAtMost: (amount) => `Entregar como máximo ${amount}`,
    orderReceiveAtLeast: (recipient, amount) => `${recipient} recibe al menos ${amount}`,
    orderExpiry: (date) => `Válida hasta ${date} (UTC)`,
    orderNoExpiry: "Sin vencimiento",
    orderPartialFill: "Puede ejecutarse por partes al mismo precio",
    orderAllowedSender: (suffix) =>
      `Solo un tomador cuya dirección termine en ${suffix} puede ejecutarla`,
    orderExclusiveFiller: (filler) => `${filler} tiene el derecho exclusivo de ejecutarla primero`,
    safeTransaction: (safe, nonce) => `Safe ${safe}, transacción ${nonce}`,
    safeDelegatecall: (target) =>
      `Ejecuta el código de ${target} con la plena autoridad del Safe (delegatecall)`,
    safeRefund: (receiver, amount, price) =>
      `Paga a ${receiver ?? "quien la ejecute"} un reembolso de gas de hasta ${amount}, más ${price} por unidad de gas de sobrecoste de la llamada`,
    send: (amount, to) => `Enviar ${amount} a ${to}`,
    sendTokenAccount: (amount, tokenAccount, to) =>
      `Enviar ${amount} unidades base del token de la cuenta ${tokenAccount} a ${to}`,
    sendToOwner: (amount, owner, tokenAccount) =>
      `Enviar ${amount} a ${owner} (cuenta de token ${tokenAccount})`,
    sendOwnUnusual: (amount, to, path) =>
      `Enviar ${amount} a tu propia dirección ${to} en la ruta inusual ${path}`,
    burn: (amount) => `Quemar ${amount}: va a una salida que no se puede gastar y se pierde`,
    burnTokenAccount: (amount, account) =>
      `Quemar ${amount} de la cuenta de token ${account}; se destruye`,
    allow: (spender, amount) => `Permitir que ${spender} gaste ${amount}`,
    unlimited: (asset) => `${asset} ilimitado`,
    revoke: (spender, asset) => `Revocar el límite de gasto de ${spender} para ${asset}`,
    increase: (spender, amount) => `Permitir que ${spender} gaste ${amount} más`,
    decrease: (spender, amount) => `Reducir en ${amount} el límite de gasto de ${spender}`,
    takeOnce: (spender, amount) => `Permitir que ${spender} tome ${amount} una sola vez`,
    viaPermit2: " mediante Permit2",
    viaAllowanceHolder: " mediante AllowanceHolder",
    receiveMin: (amount, to) => `Recibir al menos ${amount} en ${to}`,
    platformFee: (bps, account) =>
      `Comisión de plataforma de Jupiter: ${bps} bps a cuenta de token ${account}`,
    settlerFee: (bps, asset, recipient) => `Comisión de 0x: ${bps} bps de ${asset} a ${recipient}`,
    receiveMinTokenAccount: (amount, tokenAccount) =>
      `Recibir al menos ${amount} unidades base del token de la cuenta ${tokenAccount}`,
    hyperliquidDeposit: (amount, dex, recipient) =>
      `Depositar ${amount} en tu cuenta ${dex} de Hyperliquid ${recipient}`,
    hyperliquidFee: (amount) => `Comisión de Circle de como máximo ${amount}`,
    until: (date) => ` hasta ${date} (UTC)`,
    operatorAllow: (spender, asset) => `Permitir a ${spender} mover todos los tokens de ${asset}`,
    operatorRevoke: (spender, asset) =>
      `Revocar el acceso de ${spender} a todos los tokens de ${asset}`,
    maxFee: (fee) => `Comisión máx. ${fee}`,
    feeUnknown: "Comisión desconocida",
    networkLine: (label) => `Red: ${label}`,
    unknownEvmChain: (chainId) => `Cadena EVM ${chainId}`,
    unverifiedToken: (amount, asset) => `${amount} unidades base de token no verificado ${asset}`,
    warnings: {
      "stake-lockup": () =>
        "La cuenta de staking está bloqueada: sus fondos no pueden moverse hasta que venza el bloqueo",
      "sighash-single-anyonecanpay": () =>
        "Las entradas firmadas solo comprometen sus salidas del mismo índice; el resto de la transacción puede cambiar",
      "permit2-witness": () => "Este permiso incluye condiciones adicionales (un witness)",
      "delegation-replaced": (message) => message,
      "token-2022-transfer-fee": (message) => message,
      "token-2022-extension": (message) => message,
      "fiat24-internal-account": (message) =>
        `La cuenta Fiat24 #${message} es una cuenta exclusiva del emisor (primer dígito 9), no de un cliente: esto no es un pago a una persona`,
      "fiat24-card-pull": () =>
        "El contrato de tarjeta Fiat24 puede cobrar hasta este límite de gasto, sin preguntarte, en cada pago que autorice el emisor",
      "fiat24-unlimited-approval": (role) =>
        `Peligro: un límite de gasto ilimitado permite al contrato de ${role === "card" ? "tarjeta" : "recarga y cambio"} Fiat24 vaciar tu saldo de este token`,
      "fiat24-issuer-rate": () =>
        "Fiat24 fija el tipo de cambio al ejecutarse la transacción; no hay mínimo garantizado",
      "fiat24-exact-out-unbounded": () =>
        "Lo que pagas solo está limitado por tu límite de gasto para el contrato de recarga y cambio de Fiat24",
      "fiat24-payee-offchain": () =>
        "Fiat24 elige fuera de la cadena la cuenta bancaria de este beneficiario; la billetera no puede verificar quién recibe el pago",
      "fiat24-swap-quote": () =>
        "El intercambio a USDC se cotiza en la propia transacción; sin límite de deslizamiento",
      "fiat24-account-link": () =>
        "Abrir la cuenta vincula permanentemente esta dirección a la identidad que verifiques con Fiat24",
      "fiat24-account-move": (message) =>
        `Peligro: esto transfiere el control de la cuenta Fiat24 ${message}, con su dinero y la identidad verificada para ella`,
      "fiat24-account-burn": () =>
        "Abrir la cuenta quema F24 al precio que Fiat24 fija para este número de cuenta, hasta tu límite de gasto de F24 para el contrato de cuentas de Fiat24",
      "unusual-own-output": () =>
        "Los fondos enviados a tu propia dirección en una ruta inusual pueden no aparecer en esta billetera",
      "unconfirmed-signer-output": (message) =>
        `Peligro: el dispositivo nunca confirmó la clave detrás de ${message}; puede no ser tuya. Comprueba en el dispositivo una dirección de esta cuenta antes de enviarle fondos`,
    },
    bridgeLine: (network, amount, to, deadline, refundTo) =>
      `Puente a ${network}: recibir al menos ${amount} en ${to}; se reembolsa a ${refundTo} si no se ejecuta antes de ${deadline} (UTC)`,
    delegateTo: (name, version) =>
      `Delegar esta cuenta a ${name} v${version}; el contrato puede ejecutar llamadas en su nombre`,
    revokeDelegation: "Revocar la delegación de contrato de esta cuenta",
    stakeRole: { staker: "de staking", withdrawer: "de retiro" },
    stakeAuthority: (account, role, authority) =>
      `Dar a ${authority} la autoridad ${role} sobre la cuenta de staking ${account}`,
    hlChain: { Mainnet: "Hyperliquid Mainnet", Testnet: "Hyperliquid Testnet" },
    hlUsdSend: (amount, destination) => `Enviar ${amount} USDC a ${destination} en Hyperliquid`,
    hlWithdraw: (amount, destination) =>
      `Retirar ${amount} USDC de Hyperliquid a ${destination} mediante el puente de Hyperliquid`,
    hlWithdrawFee: "Hyperliquid cobra una comisión de retiro",
    hlSpotSend: (amount, token, destination) =>
      `Enviar ${amount} del token ${token} a ${destination} en Hyperliquid`,
    hlTokenId: "La billetera no puede verificar el nombre del token; comprueba su id",
    hlClassTransfer: (amount, toPerp) =>
      toPerp
        ? `Mover ${amount} USDC de tu saldo spot de Hyperliquid a perps`
        : `Mover ${amount} USDC de tu saldo de perps de Hyperliquid a spot`,
    hlDex: (dex) => (dex === "" ? "perps" : dex === "spot" ? "spot" : `DEX ${dex}`),
    hlSendAsset: (amount, token, sourceDex, destination, destinationDex) =>
      `Enviar ${amount} del token ${token} de ${sourceDex} a ${destinationDex} de ${destination}`,
    hlSubAccount: (address) => `Desde la subcuenta ${address}`,
    hlStakeDeposit: (hype) => `Mover ${hype} HYPE de tu saldo spot al staking`,
    hlStakeWithdraw: (hype) =>
      `Mover ${hype} HYPE del staking a tu saldo spot; llega tras la cola de 7 días para salir del staking de Hyperliquid`,
    hlDelegate: (hype, validator) => `Delegar ${hype} HYPE al validador ${validator}`,
    hlUndelegate: (hype, validator) =>
      `Retirar la delegación de ${hype} HYPE del validador ${validator}`,
    hlApproveAgent: (agent, name) =>
      name === undefined
        ? `Aprobar el agente ${agent} (sin nombre)`
        : `Aprobar el agente ${agent} llamado "${name}"`,
    hlAgentExpiry: (date) => `Válido hasta ${date} (UTC)`,
    hlAgentNoExpiry:
      "El nombre no indica vencimiento: se aplica el plazo predeterminado de Hyperliquid",
    hlAgentHeld: "Esta billetera guarda la clave del agente",
    hlAgentNotHeld:
      "Esta billetera no guarda la clave del agente: quien la tenga puede operar con esta cuenta",
    hlAgentPowers:
      "El agente puede operar para esta cuenta y sus subcuentas y mover fondos dentro de Hyperliquid, incluso a bóvedas, sin preguntarte. No puede retirar ni enviar fondos a otras cuentas.",
    hlBuilderFee: (builder, rate) =>
      `Permitir que el builder ${builder} cobre hasta ${rate} del valor de cada orden`,
    pmOrderTitle: "Confirmar orden",
    pmExchange: (name, address) => `Polymarket ${name} ${address}`,
    pmProxyFunds: (maker) => `Fondos de tu billetera proxy de Polymarket ${maker}`,
    pmSafeFunds: (maker) => `Fondos de tu Safe de Polymarket ${maker}`,
    pmDepositFunds: (maker) =>
      `Fondos de la billetera de depósito ${maker}; solo la firma de su dueño hace válida esta orden`,
    pmBuyShares: (shares, tokenId) =>
      `Comprar al menos ${shares} participaciones del token de resultado ${tokenId}`,
    pmPayMax: (pusd, price) =>
      `Pagar como máximo ${pusd} pUSD (precio ${price} pUSD por participación)`,
    pmSellShares: (shares, tokenId) =>
      `Vender ${shares} participaciones del token de resultado ${tokenId}`,
    pmReceiveMin: (pusd, price) =>
      `Recibir al menos ${pusd} pUSD antes de comisiones (precio ${price} pUSD por participación)`,
    pmFeeSetAtMatch:
      "Polymarket fija la comisión de negociación al casar la orden; esta firma no la limita",
    pmBuilder: (hex) => `Código de builder ${hex}`,
    pmMetadata: (hex) => `Metadatos de la orden ${hex}`,
    pmAuthFor: (address) => `Crear o derivar credenciales de API de Polymarket para ${address}`,
    pmAuthTime: (date) => `Hora ${date} (UTC)`,
    pmAuthNonce: (nonce) => `Nonce de la credencial ${nonce}`,
    pmAuthScope:
      "Las credenciales autentican solicitudes de la cuenta, como cancelar órdenes; cada orden sigue necesitando tu firma",
    pmBatchHeader: (wallet, nonce, deadline) =>
      `Billetera de depósito Polymarket ${wallet}: lote ${nonce}, vence ${deadline} (UTC)`,
    pmReceiveAt: (amount, to, recipient) =>
      `Recibir ${amount} en ${to}${recipient === "self" ? " (esta billetera)" : recipient === "signer" ? " (tu cuenta)" : ""}`,
    pmRedeemWhole: (system, conditionId) =>
      `Canjear todo tu saldo de los resultados 0 y 1 de Polymarket ${system}, condición ${conditionId}`,
    pmRedeemShares: (shares, outcome, system, conditionId) =>
      `Canjear ${shares} participaciones del resultado ${outcome} de Polymarket ${system}, condición ${conditionId}`,
    pmRedeemPayout:
      "El pago en pUSD lo fija la resolución on-chain del mercado y va a esta billetera; esta firma no fija su importe",
    pmMergeShares: (amount, system, conditionId) =>
      `Fusionar ${amount} participaciones de cada resultado 0 y 1 de Polymarket ${system}, condición ${conditionId}, en ${amount} pUSD, pagados a esta billetera`,
    polymarketFunction:
      "La billetera no puede describir esta llamada de Polymarket: una función no reconocida o argumentos fuera de forma de una rampa de colateral, adaptador o V2 Router fijados de Polymarket",
    stakeCreate: (account, amount) => `Crear la cuenta de staking ${account} con ${amount}`,
    stakeDelegate: (account, validator) =>
      `Delegar la cuenta de staking ${account} al validador ${validator}`,
    stakeDeactivate: (account) => `Desactivar el staking ${account}`,
    stakeWithdraw: (amount, account, to) => `Retirar ${amount} de ${account} a ${to}`,
    stakeSplit: (amount, account, to) =>
      `Dividir ${amount} de la cuenta de staking ${account} en ${to}`,
    lidoSubmit: (amount, receive) =>
      `Hacer staking de ${amount} con Lido y recibir unos ${receive}`,
    lidoRequest: (amount, owner) =>
      `Solicitar el retiro de ${amount}; el NFT de reclamación va a ${owner}`,
    lidoClaim: (ids) => `Reclamar los retiros de Lido ${ids}`,
    tronFreeze: (amount, resource) => `Hacer staking de ${amount} para obtener ${resource}`,
    tronUnfreeze: (amount, resource) =>
      `Sacar del staking ${amount} de ${resource}; podrá retirarse tras el periodo de espera de la red`,
    tronDelegateResource: (resource, amount, receiver, lock) =>
      `Delegar a ${receiver} el ${resource} de ${amount} en staking${lock}`,
    tronLockDefault: ", bloqueado los 86400 bloques predeterminados (unas 72 h)",
    tronLock: (blocks, hours) => `, bloqueado ${blocks} bloques (unas ${hours} h)`,
    tronUndelegateResource: (resource, amount, receiver) =>
      `Recuperar de ${receiver} el ${resource} de ${amount} en staking`,
    tronWithdrawUnfrozen:
      "Retirar todo el TRX sacado del staking cuyo periodo de espera ha terminado",
    tronCancelUnfreeze:
      "Cancelar todas las salidas de staking pendientes, volviéndolas a poner en staking, y retirar las ya vencidas",
    tronClaimRewards: "Reclamar las recompensas de votación a esta cuenta",
    tronVoteHeader: "Sustituir todos los votos actuales de esta cuenta por:",
    tronVote: (count, witness) => `${count} votos para el superrepresentante ${witness}`,
    tronTakeover: (addresses) =>
      `Toma de control de la cuenta: esto da el control de esta cuenta a ${addresses.join(", ")}. Quien tenga estas claves puede mover todos sus activos.`,
    tronContract: (name) =>
      `La billetera no admite el contrato TRON ${name} y no puede mostrar lo que hace`,
    tronField: "Esta transacción contiene campos que la billetera no puede mostrar",
    tronPermissionKind: { owner: "Propietario", witness: "Testigo", active: "Activo" },
    tronPermission: (kind, name, threshold, keys, operations) =>
      `Permiso ${kind} "${name}": umbral ${threshold}; claves ${keys.map((k) => `${k.address} (peso ${k.weight})`).join(", ")}${operations === undefined ? "" : operations.length === 0 ? "; no permite ninguna transacción" : `; permite ${operations.join(", ")}`}`,
    tronPermissionId: (id) => `Firma con el permiso ${id} de esta cuenta`,
    memoHeading: "Memo:",
    memoData: (hex) => `Datos del memo ${hex}`,
    memoLength: (n) => `Memo de ${n} bytes`,
    tronExpires: (datetime) => `Vence el ${datetime} (UTC)`,
    tronFeeLimit: (fee) =>
      `Comisión máx. ${fee} por energía; además pueden cobrarse comisiones de ancho de banda`,
    tronBandwidthFee: "Pueden cobrarse comisiones de ancho de banda o de activación de cuenta",
    tronResource: { bandwidth: "ancho de banda", energy: "energía", "tron-power": "TRON Power" },
    authAnyone: "Cualquiera que tenga esta firma puede enviar la transferencia",
    authOnlyRecipient: (to) => `Solo ${to} puede enviar la transferencia`,
    authWindow: (after, before) =>
      after !== undefined && before !== undefined
        ? `Válida después de ${after} y antes de ${before} (UTC)`
        : before === undefined
          ? after === undefined
            ? "Sin vencimiento"
            : `Válida después de ${after} (UTC); sin vencimiento`
          : `Válida antes de ${before} (UTC)`,
    authCancel: (nonce) =>
      `Cancelar la autorización de transferencia no usada ${nonce}; no se mueven fondos`,
    morphoGrant: (x) =>
      `Permitir que ${x} gestione tus posiciones en Morpho: puede retirar tus activos depositados y tu colateral y pedir préstamos con tu colateral, enviando los fondos a cualquier lugar`,
    morphoRevoke: (x) => `Revocar la autoridad de ${x} sobre tus posiciones en Morpho`,
    aaveCredit: (x, amount) =>
      `Permitir que ${x} pida prestado hasta ${amount} con tu crédito de Aave: la deuda es tuya y tu colateral la respalda`,
    aaveRevoke: (x, asset) => `Revocar el límite de préstamo de ${x} en Aave para ${asset}`,
    authorityUnverified: (c) =>
      `La billetera no conoce el contrato ${c}; puede otorgar otros poderes`,
    snapshotAlias: (x) =>
      `Permitir que ${x} vote, cree propuestas y actúe en Snapshot en tu nombre`,
    signatureDeadline: (date) => `Esta firma puede usarse hasta ${date} (UTC)`,
    fcAddKey: (key, fid) =>
      `Añadir la clave de firma ${key} a tu cuenta de Farcaster, a petición de la app fid ${fid}; hasta que la quites, puede publicar, reaccionar y seguir en tu nombre`,
    fcKeyRequest: (fid, key) =>
      `Como app fid ${fid}, solicitar la clave de firma ${key} para un usuario de Farcaster`,
    fiat24SendToAccount: (amount, account) =>
      `Enviar ${amount} a la cuenta Fiat24 #${account} (a quien la tenga cuando se ejecute la transacción)`,
    fiat24Spender: { card: " (tarjeta Fiat24)", deposit: " (recarga y cambio de Fiat24)" },
    fiat24Function:
      "La billetera no puede describir esta llamada de Fiat24: una función no reconocida de un contrato de Fiat24, o una función de Fiat24 enviada a otro contrato o red",
    fiat24ReceiveAtRate: (symbol) =>
      `Recibir ${symbol} al cambio que fije Fiat24 al ejecutar la transacción; sin mínimo`,
    fiat24ExactOut: (amount, pay) =>
      `Recibir ${amount}; pagar ${pay} al tipo de cambio que fija Fiat24`,
    fiat24Payout: (amount) =>
      `Pagar ${amount} por transferencia bancaria a un beneficiario de Fiat24`,
    fiat24PayoutPayee: (payee) => `Beneficiario Fiat24 ${payee}`,
    fiat24PayoutPurpose: (purposeId) => `Finalidad ${purposeId}`,
    fiat24PayoutReference: (ref) => `Referencia Fiat24 ${ref}`,
    fiat24OpenAccount: (account) => `Abrir la cuenta Fiat24 #${account} para esta dirección`,
    fiat24Grant:
      "Esto es una autorización de acceso a una cuenta Fiat24: hasta que venza, cualquiera que tenga la firma puede leer tu perfil y los datos de tu tarjeta y cambiar tarjetas, beneficiarios y tu correo. La billetera solo firma autorizaciones de Fiat24 que construye ella misma.",
    fiat24SessionTitle: "Permitir acceso a la cuenta Fiat24",
    fiat24SessionBearer: (date) =>
      `Autorización al portador de la cuenta Fiat24 de la dirección firmante, válida hasta ${date} (UTC)`,
    fiat24SessionPower:
      "Hasta entonces, quien la tenga puede ver tu perfil Fiat24, contacto y datos de tarjeta, y crear o cambiar tarjetas, beneficiarios y tu correo (canal del código de un solo uso de tarjeta)",
    fiat24SessionSigns: (message) => `Firma: ${message}`,
    clearApproval: (asset, id) => `Borrar la aprobación de ${asset} #${id}`,
    delegateRevoked: (account) => `Revocar el delegado de la cuenta de token ${account}`,
  },
  spark: {
    titles: {
      transfer: "Confirmar transferencia de Spark",
      lightning: "Confirmar pago Lightning",
      exit: "Confirmar retiro",
      onchain: "Confirmar envío en cadena",
      token: "Confirmar transferencia de token",
    },
    send: (sats, to) => `Enviar ${sats} sats a ${to}`,
    pay: (sats, hash) => `Pagar ${sats} sats, hash de pago ${hash}`,
    payOpen: (hash) => `Pagar una factura Lightning, hash de pago ${hash}`,
    withdraw: (sats, address) => `Retirar ${sats} sats a ${address}`,
    maxFee: (maxFee) => `Comisión máx. ${maxFee} sats`,
    sendToken: (amount, token, to) => `Enviar ${amount} del token ${token} a ${to}`,
  },
  device: {
    clear: "el dispositivo muestra la solicitud completa; compruébala en el dispositivo",
    blind: "el dispositivo no puede mostrar esta solicitud completa; la firma es ciega",
  },
  cardText: {
    opName: {
      status: "Estado de la tarjeta",
      add: "Añadir tarjeta",
      accounts: "Cargar cuentas",
      health: "Revisión de la tarjeta",
      "change-access": "Cambiar código de acceso",
      erase: "Borrar tarjeta",
      create: "Crear billetera en tarjeta",
      transfer: "Preparar tarjeta",
      reseal: "Resellar tarjeta",
      sign: "Firmar",
    },
    tapRetry: (name) => `${name}: acerca de nuevo la tarjeta para continuar`,
    tapRetryCard: (name, card) => `${name}: acerca de nuevo la tarjeta ${card} para continuar`,
    tapHold: (name) => `${name}: acerca una tarjeta qntx al lector`,
    tapHoldCard: (name, card) => `${name}: acerca la tarjeta ${card} al lector`,
    accessCode: "Introduce el código de acceso de esta tarjeta",
    accessCodeCard: (card) => `Introduce el código de acceso de la tarjeta ${card}`,
    lastAttempt: (base) => `${base}: último intento, un código erróneo borra esta tarjeta`,
    attemptsLeft: (base, remaining) => `${base}: quedan ${remaining}`,
    newAccessCode:
      "Elige un nuevo código de acceso (8–64 caracteres imprimibles; 6–7 requiere repetirlo)",
    confirmShort: "El código es corto: vuelve a introducirlo para confirmar",
    confirmAgain: "Vuelve a introducir el nuevo código de acceso",
    shortId: "Introduce el ID corto impreso en la tarjeta",
    signAny: "Acerca una tarjeta qntx para firmar",
    signCard: (card) => `Acerca la tarjeta ${card} para firmar`,
    tampered: "Alguien probó códigos en esta tarjeta desde otro lugar",
    unchanged: "El código de acceso no cambió — el código anterior sigue vigente",
  },
  hyperliquidAgent: {
    title: "Aprobar agente de Hyperliquid",
    agent: (name, scope) => `Agente de trading Hyperliquid "${name}" en ${scope}`,
    validUntil: (day) => `Válido hasta ${day}`,
    budget: (notional) =>
      `Presupuesto de compra: ${notional} (suma de precio × tamaño; moneda de cotización)`,
    leverage: (max) => `Apalancamiento máx.: ${max}x`,
    capPerp: "Tamaño máx. compra/venta — perp: ",
    capSpot: "Tamaño máx. compra/venta — spot: ",
    sells: "Las ventas pueden ejecutarse a cualquier precio que acepte el exchange",
    remaining: (left) => `Presupuesto restante: ${left}`,
  },
};
