import type { PromptTable } from "./table.ts";

export const ko: PromptTable = {
  core: {
    unlock: { title: "지갑 잠금 해제", description: "지갑 잠금을 해제하려면 본인 인증을 하세요" },
    create: {
      title: "지갑 보호",
      description: "이 기기로 지갑을 보호하려면 본인 인증을 하세요",
    },
    "export-mnemonic": {
      title: "복구 문구 내보내기",
      description: "복구 문구를 표시하려면 본인 인증을 하세요",
    },
    "export-private-key": {
      title: "개인 키 내보내기",
      description: "개인 키를 내보내려면 본인 인증을 하세요",
    },
    "delete-wallet": {
      title: "지갑 삭제",
      description: "이 기기에서 이 지갑을 삭제하려면 본인 인증을 하세요",
    },
    "remove-private-key": {
      title: "키 삭제",
      description: "이 키를 삭제하려면 본인 인증을 하세요",
    },
    backup: {
      title: "클라우드 백업 켜기",
      description: "클라우드 백업을 켜려면 본인 인증을 하세요",
    },
    "disable-backup": {
      title: "클라우드 백업 끄기",
      description: "클라우드 백업을 끄려면 본인 인증을 하세요",
    },
    "manage-factors": {
      title: "잠금 해제 방법 관리",
      description: "지갑 잠금 해제 방법을 변경하려면 본인 인증을 하세요",
    },
    "app-lock": {
      title: "앱 잠금",
      description: "앱 잠금을 변경하려면 본인 인증을 하세요",
    },
    "enable-blind-signing": {
      title: "블라인드 서명 허용",
      description: "지갑이 내용을 표시할 수 없는 요청의 서명을 허용하려면 본인 인증을 하세요",
    },
    "disable-blind-signing": {
      title: "블라인드 서명 끄기",
      description: "지갑이 표시할 수 없는 요청의 서명을 중지하려면 본인 인증을 하세요",
    },
    reset: {
      title: "지갑 초기화",
      description: "이 기기의 지갑 데이터를 모두 지우려면 기기 소유자임을 인증하세요",
    },
  },
  card: {
    "card-change-access": (cards) => ({
      title: "카드 액세스 코드 변경",
      description: `${cards}의 액세스 코드를 변경하려면 본인 인증을 하세요`,
    }),
    "card-erase": (cards) => ({
      title: "카드의 지갑 지우기",
      description: `${cards}의 지갑을 지우려면 본인 인증을 하세요`,
    }),
    "card-create": (cards) => ({
      title: "카드 지갑 만들기",
      description: `지갑을 ${cards}에 옮기려면 본인 인증을 하세요`,
    }),
    "card-transfer": (cards) => ({
      title: "멤버 카드 쓰기",
      description: `지갑을 ${cards}에 쓰려면 본인 인증을 하세요`,
    }),
    "card-reseal": (cards) => ({
      title: "카드 재봉인",
      description: `${cards}에 새 액세스 코드를 설정하려면 본인 인증을 하세요`,
    }),
    "card-forget-access": (cards) => ({
      title: "카드 액세스 코드 삭제",
      description: `저장된 ${cards}의 액세스 코드를 삭제하려면 본인 인증을 하세요`,
    }),
    "card-add": () => ({
      title: "카드 지갑 추가",
      description: "카드의 지갑을 이 기기에 추가하려면 본인 인증을 하세요",
    }),
  },
  hardware: {
    "hardware-pair": (device) => ({
      title: `${device} 페어링`,
      description: `이 ${device}와(과) 페어링하려면 본인 인증을 하세요 — 공개 키가 이 기기에 고정됩니다`,
    }),
    "hardware-accounts": (device, g) => ({
      title: `${device} 키 가져오기`,
      description: `이 ${device}에서 계정 ${g}의 공개 키를 가져오려면 본인 인증을 하세요`,
    }),
  },
  exportAccount: {
    title: "보기 전용 지갑 연결",
    share: (g) => `계정 ${g}의 공개 키 공유 — 개인 키는 절대 포함되지 않습니다`,
    unconfirmed: (path) =>
      `⚠ 기기에서 확인되지 않음 — 먼저 기기에서 이 계정의 주소를 확인하세요: ${path}`,
    evmAccount: (path) => `EVM: 이 지갑의 모든 계정 주소(${path})`,
    leaf: (family, g, path) => `계정 ${g}의 ${family} 주소(${path})`,
    btcAccount: (template, network, g, path) =>
      `${network}의 Bitcoin ${template}: 계정 ${g}의 모든 주소(${path})`,
    btcTemplate: {
      "btc.bip44": "레거시(BIP-44)",
      "btc.bip49": "래핑된 SegWit(BIP-49)",
      "btc.bip84": "네이티브 SegWit(BIP-84)",
      "btc.bip86": "Taproot(BIP-86)",
    },
  },
  backupPassword: {
    choose: "클라우드 백업 비밀번호 설정",
    again: "비밀번호 다시 입력",
    mismatch: "비밀번호가 일치하지 않습니다 — 클라우드 백업 비밀번호 설정",
    short: "12자 이상 입력하세요 — 클라우드 백업 비밀번호 설정",
    enter: "클라우드 백업 비밀번호 입력",
  },
  backupCredentialName: "클라우드 백업 키",
  sessionApprovalCode: (code) => `이 한도를 승인하려면 아래에 ${code} 입력`,
  chain: {
    titles: {
      transfer: "전송 확인",
      approve: "승인 확인",
      "contract-call": "계약 호출 확인",
      swap: "스왑 확인",
      message: "서명 확인",
      authorization: "계정 권한 부여 확인",
      batch: "일괄 거래 확인",
      stake: "스테이킹 확인",
      bridge: "브리지 확인",
      payout: "지급 확인",
    },
    blindTitle: "블라인드 서명 확인",
    blindBytes: "지갑이 서명 내용을 표시할 수 없습니다. 앱을 완전히 신뢰할 때만 서명하세요.",
    textHazard: {
      "digest-length":
        "이 32바이트 메시지는 해시일 수 있습니다. 서명하면 그 해시가 약속하는 모든 것을 승인할 수 있습니다",
      "hidden-characters":
        "이 텍스트에는 숨겨진 문자나 표시 순서를 바꾸는 문자(�로 표시)가 있습니다. 보이는 내용과 서명되는 내용이 다를 수 있습니다",
      "encoded-bytes":
        "이 텍스트는 원시 바이트를 인코딩한 것입니다. 지갑은 그것이 무엇을 승인하는지 볼 수 없습니다",
    },
    bytesData: (hex) => `데이터 ${hex}`,
    bytesLength: (bytes) => `${bytes}바이트`,
    otherOutflows: "다른 유출이 있을 수 있습니다",
    unverifiedEffects: "지갑은 이 호출이 무엇을 하는지 검증할 수 없습니다",
    externalInputs: "다른 서명자의 입력이 포함되어 있어 수수료를 검증할 수 없습니다",
    solanaPrograms: (ids) => `지갑이 해석할 수 없는 프로그램 호출: ${ids}`,
    solanaProgramsWarning: "이 프로그램들은 이 거래에 포함된 계정의 자산을 옮길 수 있습니다",
    solanaLookupTable:
      "이 프롬프트에 표시될 계정은 기기가 검증할 수 없는 주소 조회 테이블에서 불러온 것입니다",
    programAuthority: (program, sol) =>
      sol
        ? `프로그램 ${program}이(가) 이 계정의 서명을 받습니다: 이 계정의 SOL을 모두 옮길 수 있습니다`
        : `프로그램 ${program}이(가) 이 계정의 서명을 받습니다`,
    programAuthorityAccounts: (program, items) =>
      `프로그램 ${program}이(가) 이 계정의 권한으로 다음을 조작할 수 있습니다: ${items.join("; ")}`,
    programAuthorityYours: (symbol, address) => `내 ${symbol} 계정 ${address}`,
    programAuthorityMaybeYours: (address) => `${address}(내 계정일 수 있음)`,
    programAuthorityUnbounded: (program) =>
      `프로그램 ${program}이(가) 이 계정의 서명을 받으며, 지갑이 나열할 수 없는 계정에도 접근할 수 있습니다`,
    tokenFunction: (symbol, address) =>
      `토큰 ${symbol} ${address}의 알 수 없는 함수가 이 토큰을 옮길 수 있습니다`,
    accountCode: "이 계정 자체의 코드를 전체 권한으로 실행합니다",
    callContract: (address, selector) => `계약 ${address}의 함수 ${selector} 호출`,
    deployContract: (address) => `계약 ${address} 배포`,
    signInTitle: "로그인 확인",
    signInTo: (domain) => `${domain}에 로그인`,
    signInAccount: (address) => `계정 ${address}`,
    signInUri: (uri) => `URI ${uri}`,
    signInMalformed: "로그인 요청처럼 보이지만 유효한 형식이 아닙니다",
    messageHeading: "메시지:",
    omitted: (count) => `… 표시되지 않은 문자 ${count}개 더 있음`,
    typedApp: (name) => `앱: ${name}`,
    typedContract: (address) => `검증 계약 ${address}`,
    typedType: (name) => `유형: ${name}`,
    typedUnverified: "지갑은 이 서명이 무엇을 승인하는지 검증할 수 없습니다",
    typedField: (path, value) => `${path} = ${value}`,
    typedCommitment:
      "해시나 원시 바이트에 서명합니다. 지갑은 그것이 무엇을 약속하는지 볼 수 없습니다",
    typedVariant:
      "지갑이 이 종류의 서명은 알지만 이 형태는 알지 못합니다. 자산 이동을 승인할 수 있습니다",
    typedOversize: "이 타입 데이터는 너무 커서 전체를 표시할 수 없습니다",
    orderGive: (amount) => `${amount} 제공`,
    orderReceive: (recipient, amount) => `${recipient}이(가) ${amount} 수령`,
    anyTokenOf: (token) => `${token}의 임의 토큰`,
    tokenInSet: (token, root) => `Merkle 루트 ${root} 집합에 속한 ${token}의 토큰`,
    zoneRestriction: (zone) => `존 ${zone}은(는) 이 주문을 제한하거나 취소할 수 있습니다`,
    moreItems: (count) => `… 표시되지 않은 항목 ${count}개 더 있음`,
    moreLines: (count) => `… 표시되지 않은 줄 ${count}개 더 있음`,
    orderHeader: (name, maker) => `${maker}의 ${name} 주문`,
    orderGiveAtMost: (amount) => `최대 ${amount} 제공`,
    orderReceiveAtLeast: (recipient, amount) => `${recipient}이(가) 최소 ${amount} 수령`,
    orderExpiry: (date) => `${date}(UTC)까지 유효`,
    orderNoExpiry: "만료 없음",
    orderPartialFill: "같은 비율로 나누어 체결될 수 있습니다",
    orderAllowedSender: (suffix) => `주소가 ${suffix}(으)로 끝나는 테이커만 체결할 수 있습니다`,
    orderExclusiveFiller: (filler) => `${filler}에게 먼저 체결할 독점권이 있습니다`,
    safeTransaction: (safe, nonce) => `Safe ${safe}, 거래 ${nonce}`,
    safeDelegatecall: (target) =>
      `${target}의 코드를 Safe의 전체 권한으로 실행합니다(delegatecall)`,
    safeRefund: (receiver, amount, price) =>
      `${receiver ?? "실행하는 사람"}에게 최대 ${amount}의 가스비 환급과 호출 오버헤드 가스당 ${price}를 지급합니다`,
    send: (amount, to) => `${to}에 ${amount} 전송`,
    sendTokenAccount: (amount, tokenAccount, to) =>
      `계정 ${tokenAccount}의 토큰 ${amount} 기본 단위를 ${to}에 전송`,
    sendToOwner: (amount, owner, tokenAccount) =>
      `${owner}에 ${amount} 전송 (토큰 계정 ${tokenAccount})`,
    sendOwnUnusual: (amount, to, path) =>
      `일반적이지 않은 경로 ${path}의 내 주소 ${to}에 ${amount} 전송`,
    burn: (amount) => `${amount} 소각: 사용할 수 없는 출력으로 보내져 사라집니다`,
    burnTokenAccount: (amount, account) => `토큰 계정 ${account}에서 ${amount} 소각: 파기됩니다`,
    allow: (spender, amount) => `${spender}에게 ${amount} 지출 승인`,
    unlimited: (asset) => `무제한 ${asset}`,
    revoke: (spender, asset) => `${spender}의 ${asset} 지출 한도 철회`,
    increase: (spender, amount) => `${spender}에게 ${amount} 추가 지출 승인`,
    decrease: (spender, amount) => `${spender}의 지출 한도를 ${amount}만큼 감소`,
    takeOnce: (spender, amount) => `${spender}에게 ${amount} 1회 인출 승인`,
    viaPermit2: " (Permit2 경유)",
    viaAllowanceHolder: " (AllowanceHolder 경유)",
    receiveMin: (amount, to) => `${to}에서 최소 ${amount} 수령`,
    platformFee: (bps, account) => `Jupiter 플랫폼 수수료: ${bps}bps, 토큰 계정 ${account}(으)로`,
    settlerFee: (bps, asset, recipient) => `0x 수수료: ${asset}의 ${bps}bps, ${recipient}(으)로`,
    receiveMinTokenAccount: (amount, tokenAccount) =>
      `계정 ${tokenAccount}의 토큰을 최소 ${amount} 기본 단위 수령`,
    hyperliquidDeposit: (amount, dex, recipient) =>
      `내 Hyperliquid ${dex === "perps" ? "무기한 선물" : "현물"} 계정 ${recipient}에 ${amount} 입금`,
    hyperliquidFee: (amount) => `Circle 수수료 최대 ${amount}`,
    until: (date) => ` (${date}(UTC)까지)`,
    operatorAllow: (spender, asset) => `${spender}에게 ${asset}의 모든 토큰 이동 승인`,
    operatorRevoke: (spender, asset) => `${spender}의 ${asset} 모든 토큰 접근 권한 철회`,
    maxFee: (fee) => `최대 수수료 ${fee}`,
    feeUnknown: "수수료 알 수 없음",
    networkLine: (label) => `네트워크: ${label}`,
    unknownEvmChain: (chainId) => `EVM 체인 ${chainId}`,
    unverifiedToken: (amount, asset) => `검증되지 않은 토큰 ${asset}의 ${amount} 기본 단위`,
    warnings: {
      "stake-lockup": () =>
        "이 스테이크 계정은 잠겨 있습니다. 잠금이 끝날 때까지 자금을 옮길 수 없습니다",
      "sighash-single-anyonecanpay": () =>
        "서명한 입력은 같은 번호의 출력에만 묶입니다. 거래의 나머지는 바뀔 수 있습니다",
      "permit2-witness": () => "이 허가에는 추가 조건(witness)이 있습니다",
      "delegation-replaced": (message) => message,
      "token-2022-transfer-fee": (message) => message,
      "token-2022-extension": (message) => message,
      "fiat24-internal-account": (message) =>
        `Fiat24 계정 #${message}은(는) 발행사 전용 계정(첫 자리 9)이며 고객 계정이 아닙니다 — 개인에게 보내는 지급이 아닙니다`,
      "fiat24-card-pull": () =>
        "Fiat24 카드 계약은 발행사가 카드 결제를 승인할 때마다 언제든 묻지 않고 이 지출 한도까지 가져갈 수 있습니다",
      "fiat24-unlimited-approval": (role) =>
        `위험: 무제한 지출 한도로 Fiat24 ${role === "card" ? "카드" : "충전 및 환전"} 계약이 이 토큰의 잔액 전부를 가져갈 수 있습니다`,
      "fiat24-issuer-rate": () =>
        "환율은 거래 실행 시 Fiat24가 정합니다. 받을 최소 금액은 보장되지 않습니다",
      "fiat24-exact-out-unbounded": () =>
        "지불 금액의 상한은 Fiat24 충전 및 환전 계약에 대한 내 지출 한도뿐입니다",
      "fiat24-payee-offchain": () =>
        "Fiat24가 이 수취인을 기준으로 받을 은행 계좌를 오프체인에서 선택합니다. 지갑은 누가 지급을 받는지 검증할 수 없습니다",
      "fiat24-swap-quote": () =>
        "USDC로의 스왑 가격은 거래 안에서 정해집니다. 슬리피지 한도를 설정하지 않았습니다",
      "fiat24-account-link": () =>
        "계정을 개설하면 이 주소가 Fiat24에서 인증한 신원과 영구적으로 연결됩니다",
      "fiat24-account-move": (message) =>
        `위험: Fiat24 계정 ${message}의 통제권을 이전합니다 — 그 자금과 인증된 신원도 포함됩니다`,
      "fiat24-account-burn": () =>
        "계정을 개설하면 Fiat24가 이 계좌 번호에 정한 가격으로 F24가 소각됩니다 — Fiat24 계정 계약에 대한 내 F24 지출 한도까지입니다",
      "unusual-own-output": () =>
        "일반적이지 않은 경로의 내 주소로 보낸 자금은 이 지갑에 표시되지 않을 수 있습니다",
      "unconfirmed-signer-output": (message) =>
        `위험: 기기가 ${message}의 키를 확인한 적이 없습니다 — 내 것이 아닐 수 있습니다. 보내기 전에 기기에서 이 계정의 주소를 확인하세요`,
    },
    bridgeLine: (network, amount, to, deadline, refundTo) =>
      `${network}(으)로 브리지: ${to}에서 최소 ${amount} 수령. ${deadline}(UTC)까지 체결되지 않으면 ${refundTo}에 환불`,
    delegateTo: (name, version) =>
      `이 계정을 ${name} v${version}에 위임: 계약이 이 계정을 대신해 호출을 실행할 수 있습니다`,
    revokeDelegation: "이 계정의 계약 위임 철회",
    stakeRole: { staker: "스테이커", withdrawer: "인출" },
    stakeAuthority: (account, role, authority) =>
      `${authority}에게 스테이크 계정 ${account}의 ${role} 권한 부여`,
    hlChain: { Mainnet: "Hyperliquid 메인넷", Testnet: "Hyperliquid 테스트넷" },
    hlUsdSend: (amount, destination) => `Hyperliquid에서 ${destination}에 ${amount} USDC 전송`,
    hlWithdraw: (amount, destination) =>
      `Hyperliquid 브리지를 통해 Hyperliquid에서 ${destination}(으)로 ${amount} USDC 출금`,
    hlWithdrawFee: "Hyperliquid는 출금 수수료를 부과합니다",
    hlSpotSend: (amount, token, destination) =>
      `Hyperliquid에서 ${destination}에 토큰 ${token} ${amount} 전송`,
    hlTokenId: "지갑은 토큰 이름을 검증할 수 없습니다. ID를 확인하세요",
    hlClassTransfer: (amount, toPerp) =>
      toPerp
        ? `${amount} USDC를 Hyperliquid 현물 잔액에서 무기한 선물로 이동`
        : `${amount} USDC를 Hyperliquid 무기한 선물 잔액에서 현물로 이동`,
    hlDex: (dex) => (dex === "" ? "무기한 선물" : dex === "spot" ? "현물" : `DEX ${dex}`),
    hlSendAsset: (amount, token, sourceDex, destination, destinationDex) =>
      `토큰 ${token} ${amount} 전송: ${sourceDex}에서 ${destination}의 ${destinationDex}(으)로`,
    hlSubAccount: (address) => `하위 계정 ${address}에서`,
    hlStakeDeposit: (hype) => `${hype} HYPE를 현물 잔액에서 스테이킹으로 이동`,
    hlStakeWithdraw: (hype) =>
      `${hype} HYPE를 스테이킹에서 현물 잔액으로 이동: Hyperliquid의 7일 언스테이킹 대기열 이후 도착합니다`,
    hlDelegate: (hype, validator) => `검증자 ${validator}에게 ${hype} HYPE 위임`,
    hlUndelegate: (hype, validator) => `검증자 ${validator}에게서 ${hype} HYPE 위임 해제`,
    hlApproveAgent: (agent, name) =>
      name === undefined
        ? `에이전트 ${agent}(이름 없음) 승인`
        : `에이전트 ${agent}(이름 "${name}") 승인`,
    hlAgentExpiry: (date) => `${date}(UTC)까지 유효`,
    hlAgentNoExpiry: "이름에 만료일이 없습니다: Hyperliquid 기본 기한이 적용됩니다",
    hlAgentHeld: "에이전트 키를 이 지갑이 보유하고 있습니다",
    hlAgentNotHeld:
      "에이전트 키가 이 지갑에 없습니다: 키를 가진 사람이 이 계정으로 거래할 수 있습니다",
    hlAgentPowers:
      "에이전트는 묻지 않고 이 계정과 하위 계정으로 거래하고, 볼트 입금을 포함해 Hyperliquid 안에서 자금을 옮길 수 있습니다. 출금하거나 다른 계정으로 자금을 보낼 수는 없습니다.",
    hlBuilderFee: (builder, rate) =>
      `빌더 ${builder}에게 각 주문 금액의 최대 ${rate} 수수료 부과 승인`,
    pmOrderTitle: "주문 확인",
    pmExchange: (name, address) => `Polymarket ${name} ${address}`,
    pmProxyFunds: (maker) => `자금 출처: 내 Polymarket 프록시 지갑 ${maker}`,
    pmSafeFunds: (maker) => `자금 출처: 내 Polymarket Safe ${maker}`,
    pmDepositFunds: (maker) =>
      `자금 출처: 입금 지갑 ${maker}. 그 소유자의 서명이 있어야만 이 주문이 유효합니다`,
    pmBuyShares: (shares, tokenId) => `결과 토큰 ${tokenId} 최소 ${shares}주 매수`,
    pmPayMax: (pusd, price) => `최대 ${pusd} pUSD 지불(가격: 주당 ${price} pUSD)`,
    pmSellShares: (shares, tokenId) => `결과 토큰 ${tokenId} ${shares}주 매도`,
    pmReceiveMin: (pusd, price) =>
      `수수료 차감 전 최소 ${pusd} pUSD 수령(가격: 주당 ${price} pUSD)`,
    pmFeeSetAtMatch:
      "거래 수수료는 주문 매칭 시 Polymarket이 정합니다. 이 서명은 수수료 상한을 두지 않습니다",
    pmBuilder: (hex) => `빌더 코드 ${hex}`,
    pmMetadata: (hex) => `주문 메타데이터 ${hex}`,
    pmAuthFor: (address) => `${address}의 Polymarket API 자격 증명 생성 또는 파생`,
    pmAuthTime: (date) => `시각 ${date}(UTC)`,
    pmAuthNonce: (nonce) => `자격 증명 논스 ${nonce}`,
    pmAuthScope:
      "이 자격 증명은 주문 취소 같은 계정 요청을 인증합니다. 모든 주문에는 여전히 내 서명이 필요합니다",
    pmBatchHeader: (wallet, nonce, deadline) =>
      `Polymarket 입금 지갑 ${wallet}, 배치 ${nonce}, ${deadline}(UTC)까지 유효`,
    pmReceiveAt: (amount, to, recipient) =>
      `${to}${recipient === "self" ? "(이 지갑)" : recipient === "signer" ? "(내 계정)" : ""}에서 ${amount} 수령`,
    pmRedeemWhole: (system, conditionId) =>
      `Polymarket ${system} 조건 ${conditionId}의 결과 0 및 결과 1 잔액 전부 상환`,
    pmRedeemShares: (shares, outcome, system, conditionId) =>
      `Polymarket ${system} 조건 ${conditionId}의 결과 ${outcome} ${shares}주 상환`,
    pmRedeemPayout:
      "pUSD 지급액은 마켓의 온체인 결과 확정으로 정해지며 이 지갑으로 지급됩니다. 이 서명은 금액을 고정하지 않습니다",
    pmMergeShares: (amount, system, conditionId) =>
      `Polymarket ${system} 조건 ${conditionId}의 결과 0과 결과 1 각 ${amount}주를 ${amount} pUSD로 병합하여 이 지갑으로 지급`,
    polymarketFunction:
      "지갑이 이 Polymarket 호출을 설명할 수 없습니다: 고정된 Polymarket 담보 램프, 어댑터 또는 V2 Router의 알 수 없는 함수이거나 형식에 맞지 않는 인수입니다",
    stakeCreate: (account, amount) => `${amount}(으)로 스테이크 계정 ${account} 생성`,
    stakeDelegate: (account, validator) =>
      `스테이크 계정 ${account}을(를) 검증자 ${validator}에게 위임`,
    stakeDeactivate: (account) => `스테이크 ${account} 비활성화`,
    stakeWithdraw: (amount, account, to) => `${account}에서 ${to}(으)로 ${amount} 인출`,
    stakeSplit: (amount, account, to) =>
      `스테이크 계정 ${account}에서 ${amount}을(를) ${to}(으)로 분할`,
    lidoSubmit: (amount, receive) => `Lido에 ${amount} 스테이킹, 약 ${receive} 수령`,
    lidoRequest: (amount, owner) => `${amount} 출금 요청: 청구 NFT는 ${owner}에게 갑니다`,
    lidoClaim: (ids) => `Lido 출금 ${ids} 청구`,
    tronFreeze: (amount, resource) => `${resource} 확보를 위해 ${amount} 스테이킹`,
    tronUnfreeze: (amount, resource) =>
      `${resource}의 ${amount} 언스테이킹: 네트워크 대기 기간 후 인출할 수 있습니다`,
    tronDelegateResource: (resource, amount, receiver, lock) =>
      `스테이킹한 ${amount}의 ${resource}을(를) ${receiver}에게 위임${lock}`,
    tronLockDefault: ", 기본 86400블록(약 72시간) 잠금",
    tronLock: (blocks, hours) => `, ${blocks}블록(약 ${hours}시간) 잠금`,
    tronUndelegateResource: (resource, amount, receiver) =>
      `${receiver}에게 위임한, 스테이킹 ${amount}의 ${resource} 회수`,
    tronWithdrawUnfrozen: "대기 기간이 끝난 언스테이킹 TRX 전부 인출",
    tronCancelUnfreeze:
      "대기 중인 언스테이킹을 모두 취소해 다시 스테이킹하고, 이미 만료된 분은 인출",
    tronClaimRewards: "투표 보상을 이 계정으로 청구",
    tronVoteHeader: "이 계정의 현재 투표를 모두 다음으로 교체:",
    tronVote: (count, witness) => `슈퍼 대표 ${witness}에게 ${count}표`,
    tronTakeover: (addresses) =>
      `계정 탈취: 이 거래는 이 계정의 통제권을 ${addresses.join(", ")}에 넘깁니다. 이 키를 가진 사람은 계정의 자산을 모두 옮길 수 있습니다.`,
    tronContract: (name) =>
      `지갑은 TRON 계약 ${name}을(를) 지원하지 않아 그 동작을 표시할 수 없습니다`,
    tronField: "이 거래에는 지갑이 표시할 수 없는 필드가 있습니다",
    tronPermissionKind: { owner: "소유자", witness: "증인", active: "활성" },
    tronPermission: (kind, name, threshold, keys, operations) =>
      `${kind} 권한 "${name}": 임계값 ${threshold}; 키 ${keys.map((k) => `${k.address}(가중치 ${k.weight})`).join(", ")}${operations === undefined ? "" : operations.length === 0 ? "; 허용된 거래 없음" : `; 허용: ${operations.join(", ")}`}`,
    tronPermissionId: (id) => `이 계정의 권한 ${id}(으)로 서명`,
    memoHeading: "메모:",
    memoData: (hex) => `메모 데이터 ${hex}`,
    memoLength: (n) => `${n}바이트 메모`,
    tronExpires: (datetime) => `${datetime}(UTC)에 만료`,
    tronFeeLimit: (fee) => `에너지 최대 수수료 ${fee}. 대역폭 수수료가 추가로 부과될 수 있습니다`,
    tronBandwidthFee: "대역폭 수수료 또는 계정 활성화 수수료가 부과될 수 있습니다",
    tronResource: { bandwidth: "대역폭", energy: "에너지", "tron-power": "TRON Power" },
    authAnyone: "이 서명을 가진 사람은 누구나 이 전송을 제출할 수 있습니다",
    authOnlyRecipient: (to) => `${to}만 이 전송을 제출할 수 있습니다`,
    authWindow: (after, before) =>
      after !== undefined && before !== undefined
        ? `${after} 이후 ${before} 이전에 유효(UTC)`
        : before === undefined
          ? after === undefined
            ? "만료 없음"
            : `${after}(UTC) 이후 유효, 만료 없음`
          : `${before}(UTC) 이전에 유효`,
    authCancel: (nonce) => `사용하지 않은 전송 승인 ${nonce} 취소: 자금은 이동하지 않습니다`,
    morphoGrant: (x) =>
      `${x}에게 내 Morpho 포지션 관리를 허용: 공급한 자산과 담보를 인출하고, 담보로 차입해 자금을 어디로든 보낼 수 있습니다`,
    morphoRevoke: (x) => `${x}의 내 Morpho 포지션에 대한 권한 철회`,
    aaveCredit: (x, amount) =>
      `${x}에게 내 Aave 신용으로 최대 ${amount} 차입 허용: 부채는 내가 지고 내 담보가 이를 보증합니다`,
    aaveRevoke: (x, asset) => `${x}의 Aave ${asset} 차입 한도 철회`,
    authorityUnverified: (c) =>
      `지갑이 계약 ${c}을(를) 알지 못합니다. 다른 권한을 부여할 수 있습니다`,
    snapshotAlias: (x) =>
      `${x}이(가) 나를 대신해 Snapshot에서 투표, 제안 생성 및 기타 작업을 하도록 허용`,
    signatureDeadline: (date) => `이 서명은 ${date}(UTC)까지 사용할 수 있습니다`,
    fcAddKey: (key, fid) =>
      `앱 fid ${fid}의 요청으로 내 Farcaster 계정에 서명 키 ${key} 추가: 삭제할 때까지 나를 대신해 게시물, 반응, 팔로우를 올릴 수 있습니다`,
    fcKeyRequest: (fid, key) => `앱 fid ${fid}(으)로서 Farcaster 사용자의 서명 키 ${key} 요청`,
    fiat24SendToAccount: (amount, account) =>
      `Fiat24 계정 #${account}에 ${amount} 전송(거래 실행 시점의 계정 보유자가 수취인)`,
    fiat24Spender: { card: " (Fiat24 카드)", deposit: " (Fiat24 충전 및 환전)" },
    fiat24Function:
      "지갑이 이 Fiat24 호출을 설명할 수 없습니다: Fiat24 계약의 알 수 없는 함수이거나, 다른 계약 또는 네트워크로 보낸 Fiat24 함수입니다",
    fiat24ReceiveAtRate: (symbol) =>
      `거래 실행 시 Fiat24가 정하는 환율로 ${symbol} 수령 — 최소 금액 없음`,
    fiat24ExactOut: (amount, pay) => `${amount} 수령. Fiat24가 정하는 환율로 ${pay} 지불`,
    fiat24Payout: (amount) => `Fiat24 수취인에게 은행 송금으로 ${amount} 지급`,
    fiat24PayoutPayee: (payee) => `Fiat24 수취인 ${payee}`,
    fiat24PayoutPurpose: (purposeId) => `목적 ${purposeId}`,
    fiat24PayoutReference: (ref) => `Fiat24 참조 ${ref}`,
    fiat24OpenAccount: (account) => `이 주소로 Fiat24 계정 #${account} 개설`,
    fiat24Grant:
      "이것은 Fiat24 계정 접근 허가입니다. 만료될 때까지 이 서명을 가진 사람은 누구나 내 프로필과 카드 정보를 읽고 카드, 수취인, 이메일을 변경할 수 있습니다. 지갑은 직접 만든 Fiat24 허가에만 서명합니다.",
    fiat24SessionTitle: "Fiat24 계정 접근 허용",
    fiat24SessionBearer: (date) =>
      `서명 주소의 Fiat24 계정에 대한 소지자 허가, ${date}(UTC)까지 유효`,
    fiat24SessionPower:
      "그때까지 보유자는 내 Fiat24 프로필, 연락처, 카드 정보를 읽고 카드, 수취인, 이메일을 만들거나 변경할 수 있습니다 — 이메일은 카드 일회용 비밀번호를 받는 경로입니다",
    fiat24SessionSigns: (message) => `서명 내용: ${message}`,
    clearApproval: (asset, id) => `${asset} #${id}의 승인 해제`,
    delegateRevoked: (account) => `토큰 계정 ${account}의 위임자 철회`,
  },
  spark: {
    titles: {
      transfer: "Spark 전송 확인",
      lightning: "라이트닝 결제 확인",
      exit: "출금 확인",
      onchain: "온체인 전송 확인",
      token: "토큰 전송 확인",
    },
    send: (sats, to) => `${to}에 ${sats} sats 전송`,
    pay: (sats, hash) => `${sats} sats 결제, 결제 해시 ${hash}`,
    payOpen: (hash) => `라이트닝 인보이스 결제, 결제 해시 ${hash}`,
    withdraw: (sats, address) => `${address}(으)로 ${sats} sats 출금`,
    maxFee: (maxFee) => `최대 수수료 ${maxFee} sats`,
    sendToken: (amount, token, to) => `${to}에 토큰 ${token} ${amount} 전송`,
  },
  device: {
    clear: "기기에 요청 전체가 표시됩니다 — 기기에서 확인하세요",
    blind: "기기가 이 요청을 전부 표시할 수 없습니다 — 블라인드 서명입니다",
  },
  cardText: {
    opName: {
      status: "카드 상태",
      add: "카드 추가",
      accounts: "계정 불러오기",
      health: "카드 점검",
      "change-access": "액세스 코드 변경",
      erase: "카드 지우기",
      create: "카드 지갑 만들기",
      transfer: "카드 쓰기",
      reseal: "카드 재봉인",
      sign: "서명",
    },
    tapRetry: (name) => `${name} — 계속하려면 카드를 다시 대세요`,
    tapRetryCard: (name, card) => `${name} — 계속하려면 카드 ${card}을(를) 다시 대세요`,
    tapHold: (name) => `${name} — qntx 카드를 리더기에 대세요`,
    tapHoldCard: (name, card) => `${name} — 카드 ${card}을(를) 리더기에 대세요`,
    accessCode: "이 카드의 액세스 코드 입력",
    accessCodeCard: (card) => `카드 ${card}의 액세스 코드 입력`,
    lastAttempt: (base) => `${base} — 마지막 시도입니다. 틀리면 이 카드가 지워집니다`,
    attemptsLeft: (base, remaining) => `${base} — ${remaining}회 남음`,
    newAccessCode: "새 액세스 코드 설정(인쇄 가능한 문자 8–64자, 6–7자는 한 번 더 입력 필요)",
    confirmShort: "코드가 짧습니다 — 확인을 위해 다시 입력하세요",
    confirmAgain: "새 액세스 코드 다시 입력",
    shortId: "카드에 인쇄된 짧은 ID 입력",
    signAny: "서명하려면 qntx 카드를 대세요",
    signCard: (card) => `서명하려면 카드 ${card}을(를) 대세요`,
    tampered: "누군가 다른 곳에서 이 카드에 코드를 시도했습니다",
    unchanged: "액세스 코드가 변경되지 않았습니다 — 기존 코드를 그대로 사용할 수 있습니다",
  },
  hyperliquidAgent: {
    title: "Hyperliquid 에이전트 승인",
    agent: (name, scope) => `${scope}의 Hyperliquid 거래 에이전트 "${name}"`,
    validUntil: (day) => `${day}까지 유효`,
    budget: (notional) => `매수 예산: ${notional}(매수 가격 × 수량의 합계, 호가 통화 기준)`,
    leverage: (max) => `최대 레버리지: ${max}x`,
    capPerp: "최대 수량, 매수 및 매도 — 무기한 선물: ",
    capSpot: "최대 수량, 매수 및 매도 — 현물: ",
    sells: "매도 주문은 거래소가 받아들이는 어떤 가격에도 체결될 수 있습니다",
    remaining: (left) => `남은 매수 예산: ${left}`,
  },
};
