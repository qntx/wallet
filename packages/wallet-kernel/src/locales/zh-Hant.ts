import type { PromptTable } from "./table.ts";

export const zhHant: PromptTable = {
  core: {
    unlock: { title: "解鎖錢包", description: "驗證身分以解鎖錢包" },
    create: { title: "保護錢包", description: "驗證身分以用本裝置保護錢包" },
    "export-mnemonic": { title: "匯出助記詞", description: "驗證身分以顯示助記詞" },
    "export-private-key": { title: "匯出私鑰", description: "驗證身分以匯出私鑰" },
    "delete-wallet": { title: "刪除錢包", description: "驗證身分以從本裝置刪除此錢包" },
    "remove-private-key": { title: "刪除金鑰", description: "驗證身分以刪除此金鑰" },
    backup: { title: "開啟雲端備份", description: "驗證身分以開啟雲端備份" },
    "disable-backup": { title: "關閉雲端備份", description: "驗證身分以關閉雲端備份" },
    "manage-factors": { title: "管理解鎖方式", description: "驗證身分以變更錢包的解鎖方式" },
    "app-lock": { title: "應用程式鎖", description: "驗證身分以變更應用程式鎖" },
    "enable-blind-signing": {
      title: "允許盲簽",
      description: "驗證身分以允許簽署錢包無法顯示內容的請求",
    },
    "disable-blind-signing": {
      title: "關閉盲簽",
      description: "驗證身分以停止簽署錢包無法顯示內容的請求",
    },
    reset: {
      title: "重設錢包",
      description: "驗證裝置擁有者身分以清除本裝置上的全部錢包資料",
    },
  },
  card: {
    "card-change-access": (cards) => ({
      title: "變更卡片存取碼",
      description: `驗證身分以變更卡片 ${cards} 的存取碼`,
    }),
    "card-erase": (cards) => ({
      title: "清除卡片上的錢包",
      description: `驗證身分以清除卡片 ${cards} 上的錢包`,
    }),
    "card-create": (cards) => ({
      title: "建立卡片錢包",
      description: `驗證身分以將錢包移入卡片 ${cards}`,
    }),
    "card-transfer": (cards) => ({
      title: "寫入成員卡",
      description: `驗證身分以將錢包寫入卡片 ${cards}`,
    }),
    "card-reseal": (cards) => ({
      title: "重設卡片存取碼",
      description: `驗證身分以為卡片 ${cards} 設定新的存取碼`,
    }),
    "card-forget-access": (cards) => ({
      title: "忘記卡片存取碼",
      description: `驗證身分以刪除卡片 ${cards} 已儲存的存取碼`,
    }),
    "card-add": () => ({
      title: "新增卡片錢包",
      description: "驗證身分以將卡片上的錢包新增到此裝置",
    }),
  },
  hardware: {
    "hardware-pair": (device) => ({
      title: `配對 ${device}`,
      description: `驗證身分以配對這台 ${device}——其公鑰將記錄在此裝置上`,
    }),
    "hardware-accounts": (device, g) => ({
      title: `取得 ${device} 金鑰`,
      description: `驗證身分以從這台 ${device} 取得帳戶 ${g} 的公鑰`,
    }),
  },
  exportAccount: {
    title: "連接觀察錢包",
    share: (g) => `分享帳戶 ${g} 的公鑰——絕不包含私鑰`,
    unconfirmed: (path) => `⚠ 未在裝置上確認——請先在裝置上核對此帳戶的位址：${path}`,
    evmAccount: (path) => `EVM：本錢包所有帳戶的位址（${path}）`,
    leaf: (family, g, path) => `${family} 帳戶 ${g} 的位址（${path}）`,
    btcAccount: (template, network, g, path) =>
      `${network} ${template}：帳戶 ${g} 的全部位址（${path}）`,
    btcTemplate: {
      "btc.bip44": "傳統（BIP-44）",
      "btc.bip49": "相容隔離見證（BIP-49）",
      "btc.bip84": "原生隔離見證（BIP-84）",
      "btc.bip86": "Taproot（BIP-86）",
    },
  },
  backupPassword: {
    choose: "設定雲端備份密碼",
    again: "再次輸入密碼",
    mismatch: "兩次輸入的密碼不一致——設定雲端備份密碼",
    short: "密碼至少 12 個字元——設定雲端備份密碼",
    enter: "輸入雲端備份密碼",
  },
  backupCredentialName: "雲端備份金鑰",
  sessionApprovalCode: (code) => `在下方輸入 ${code} 以核准以上限額`,
  chain: {
    titles: {
      transfer: "確認轉帳",
      approve: "確認授權",
      "contract-call": "確認合約呼叫",
      swap: "確認兌換",
      message: "確認簽名",
      authorization: "確認帳戶授權",
      batch: "確認批次交易",
      stake: "確認質押",
      bridge: "確認跨鏈",
      payout: "確認出金",
    },
    blindTitle: "確認盲簽",
    blindBytes: "錢包無法顯示簽署的內容。僅在完全信任該應用程式時簽署。",
    textHazard: {
      "digest-length": "這則 32 位元組的訊息可能是雜湊：簽署它可能授權該雜湊所承諾的任何內容",
      "hidden-characters":
        "文字含有隱藏或改變顯示順序的字元（顯示為 �）；您看到的可能與簽署的內容不同",
      "encoded-bytes": "文字是原始位元組的編碼；錢包無法看出它們授權的內容",
    },
    bytesData: (hex) => `資料 ${hex}`,
    bytesLength: (bytes) => `${bytes} 位元組`,
    otherOutflows: "可能還有其他轉出",
    unverifiedEffects: "錢包無法核實此呼叫會做什麼",
    externalInputs: "包含其他簽署者的輸入；無法核實手續費",
    solanaPrograms: (ids) => `錢包無法解碼的程式呼叫：${ids}`,
    solanaProgramsWarning: "這些程式可以轉移本交易涉及帳戶中的資產",
    solanaLookupTable: "提示列出的帳戶來自位址查詢表，本裝置無法核實其身分",
    programAuthority: (program, sol) =>
      sol
        ? `程式 ${program} 取得本帳戶的簽名：可以轉走本帳戶的全部 SOL`
        : `程式 ${program} 取得本帳戶的簽名`,
    programAuthorityAccounts: (program, items) =>
      `程式 ${program} 可以用本帳戶的權限操作：${items.join("；")}`,
    programAuthorityYours: (symbol, address) => `您的 ${symbol} 帳戶 ${address}`,
    programAuthorityMaybeYours: (address) => `${address}（可能屬於您）`,
    programAuthorityUnbounded: (program) =>
      `程式 ${program} 取得本帳戶的簽名，並可操作錢包無法列出的帳戶`,
    tokenFunction: (symbol, address) => `代幣 ${symbol} ${address} 的未知函式，可能轉走該代幣`,
    accountCode: "以本帳戶的全部權限執行其自身程式碼",
    callContract: (address, selector) => `呼叫合約 ${address}，函式 ${selector}`,
    deployContract: (address) => `部署合約 ${address}`,
    signInTitle: "確認登入",
    signInTo: (domain) => `登入 ${domain}`,
    signInAccount: (address) => `帳戶 ${address}`,
    signInUri: (uri) => `網址 ${uri}`,
    signInMalformed: "內容看似登入請求，但格式不符規範",
    messageHeading: "訊息：",
    omitted: (count) => `… 還有 ${count} 個字元未顯示`,
    typedApp: (name) => `應用程式：${name}`,
    typedContract: (address) => `驗證合約 ${address}`,
    typedType: (name) => `類型：${name}`,
    typedUnverified: "錢包無法核實此簽名授權的內容",
    typedField: (path, value) => `${path} = ${value}`,
    typedCommitment: "它簽署的是雜湊或原始位元組；錢包無法看出它們所承諾的內容",
    typedVariant: "錢包認得這類簽名，但不認得這種形式；它可能授權轉移資產",
    typedOversize: "此類型資料過大，無法完整顯示",
    orderGive: (amount) => `付出 ${amount}`,
    orderReceive: (recipient, amount) => `${recipient} 收到 ${amount}`,
    anyTokenOf: (token) => `${token} 中的任一代幣`,
    tokenInSet: (token, root) => `${token} 中 Merkle 根 ${root} 所列的代幣`,
    zoneRestriction: (zone) => `區域合約 ${zone} 可限制或取消此訂單`,
    moreItems: (count) => `… 還有 ${count} 項未顯示`,
    moreLines: (count) => `… 還有 ${count} 行未顯示`,
    orderHeader: (name, maker) => `${name} 訂單，掛單方 ${maker}`,
    orderGiveAtMost: (amount) => `最多付出 ${amount}`,
    orderReceiveAtLeast: (recipient, amount) => `${recipient} 至少收到 ${amount}`,
    orderExpiry: (date) => `有效期至 ${date}（UTC）`,
    orderNoExpiry: "無到期時間",
    orderPartialFill: "可按同一價格分批成交",
    orderAllowedSender: (suffix) => `只有位址以 ${suffix} 結尾的吃單方可以成交`,
    orderExclusiveFiller: (filler) => `${filler} 擁有優先成交的獨占權`,
    safeTransaction: (safe, nonce) => `Safe ${safe} 的第 ${nonce} 筆交易`,
    safeDelegatecall: (target) => `以 Safe 的全部權限執行 ${target} 的程式碼（delegatecall）`,
    safeRefund: (receiver, amount, price) =>
      `向 ${receiver ?? "執行者"} 支付 gas 退款：最多 ${amount}，另按每單位 gas ${price} 支付呼叫開銷`,
    send: (amount, to) => `傳送 ${amount} 到 ${to}`,
    sendTokenAccount: (amount, tokenAccount, to) =>
      `從代幣帳戶 ${tokenAccount} 傳送 ${amount} 個最小單位到 ${to}`,
    sendToOwner: (amount, owner, tokenAccount) =>
      `傳送 ${amount} 到 ${owner}（代幣帳戶 ${tokenAccount}）`,
    sendOwnUnusual: (amount, to, path) =>
      `傳送 ${amount} 到非常規路徑 ${path} 上您自己的位址 ${to}`,
    burn: (amount) => `銷毀 ${amount}：轉入無法花費的輸出，永久遺失`,
    burnTokenAccount: (amount, account) => `從代幣帳戶 ${account} 銷毀 ${amount}，永久消失`,
    allow: (spender, amount) => `授權 ${spender} 使用 ${amount}`,
    unlimited: (asset) => `無限額度的 ${asset}`,
    revoke: (spender, asset) => `撤銷 ${spender} 對 ${asset} 的授權`,
    increase: (spender, amount) => `授權 ${spender} 再使用 ${amount}`,
    decrease: (spender, amount) => `將 ${spender} 的授權額度減少 ${amount}`,
    takeOnce: (spender, amount) => `授權 ${spender} 一次性轉走 ${amount}`,
    viaPermit2: " 經 Permit2",
    viaAllowanceHolder: " 經 AllowanceHolder",
    receiveMin: (amount, to) => `至少收到 ${amount}，收款位址 ${to}`,
    platformFee: (bps, account) => `Jupiter 平台費 ${bps} bps，付至代幣帳戶 ${account}`,
    settlerFee: (bps, asset, recipient) => `0x 手續費：${asset} 的 ${bps} bps，付至 ${recipient}`,
    receiveMinTokenAccount: (amount, tokenAccount) =>
      `至少收到 ${amount} 個代幣帳戶 ${tokenAccount} 所持代幣的最小單位`,
    hyperliquidDeposit: (amount, dex, recipient) =>
      `向您的 Hyperliquid ${dex === "perps" ? "永續" : "現貨"}帳戶 ${recipient} 存入 ${amount}`,
    hyperliquidFee: (amount) => `Circle 手續費最多 ${amount}`,
    until: (date) => ` 至 ${date}（UTC）`,
    operatorAllow: (spender, asset) => `授權 ${spender} 轉走 ${asset} 的全部代幣`,
    operatorRevoke: (spender, asset) => `撤銷 ${spender} 對 ${asset} 全部代幣的授權`,
    maxFee: (fee) => `最高手續費 ${fee}`,
    feeUnknown: "手續費未知",
    networkLine: (label) => `網路：${label}`,
    unknownEvmChain: (chainId) => `EVM 鏈 ${chainId}`,
    unverifiedToken: (amount, asset) => `${amount} 個最小單位（未驗證代幣 ${asset}）`,
    warnings: {
      "stake-lockup": () => "此質押帳戶已鎖定：鎖定期結束前資金無法轉出",
      "sighash-single-anyonecanpay": () => "已簽署的輸入只綁定同序號的輸出，交易其餘部分可被更改",
      "permit2-witness": () => "此許可附帶其他條款（witness）",
      "delegation-replaced": (message) => message,
      "token-2022-transfer-fee": (message) => message,
      "token-2022-extension": (message) => message,
      "fiat24-internal-account": (message) =>
        `Fiat24 帳戶 #${message} 是僅限發行方的帳戶（首位為 9），不是客戶帳戶——這不是付款給個人`,
      "fiat24-card-pull": () =>
        "Fiat24 卡片合約可在發行方授權刷卡付款時，隨時在此額度內扣款，無需再詢問您",
      "fiat24-unlimited-approval": (role) =>
        `危險：無限額度授權允許 Fiat24 ${role === "card" ? "卡片" : "儲值與兌換"}合約轉走您此代幣的全部餘額`,
      "fiat24-issuer-rate": () => "交易執行時由 Fiat24 設定匯率；沒有保證您會收到的最低金額",
      "fiat24-exact-out-unbounded": () =>
        "您支付的金額僅以您對 Fiat24 儲值與兌換合約的授權額度為上限",
      "fiat24-payee-offchain": () =>
        "Fiat24 在鏈下依此收款人選擇收款銀行帳戶；錢包無法核實誰會收到出金",
      "fiat24-swap-quote": () => "兌換為 USDC 的價格在交易內部決定；您沒有設定滑價上限",
      "fiat24-account-link": () => "開立帳戶會將此位址與您向 Fiat24 驗證的身分永久綁定",
      "fiat24-account-move": (message) =>
        `危險：這將轉移 Fiat24 帳戶 ${message} 的控制權——包括其中的資金與已驗證的身分`,
      "fiat24-account-burn": () =>
        "開立帳戶會按 Fiat24 為此帳號設定的價格銷毀 F24——最多為您對 Fiat24 帳戶合約的 F24 授權額度",
      "unusual-own-output": () => "轉入非常規路徑上您自己位址的資金可能不會顯示在此錢包中",
      "unconfirmed-signer-output": (message) =>
        `危險：裝置從未確認 ${message} 背後的金鑰——它可能不屬於您。傳送前，請先在裝置上核對此帳戶的位址`,
    },
    bridgeLine: (network, amount, to, deadline, refundTo) =>
      `跨鏈到 ${network}：至少收到 ${amount}，收款位址 ${to}；${deadline}（UTC）前未成交則退回 ${refundTo}`,
    delegateTo: (name, version) => `將此帳戶委託給 ${name} v${version}；該合約可代其執行呼叫`,
    revokeDelegation: "撤銷此帳戶的合約委託",
    stakeRole: { staker: "質押", withdrawer: "提取" },
    stakeAuthority: (account, role, authority) =>
      `將質押帳戶 ${account} 的${role}權限交給 ${authority}`,
    hlChain: { Mainnet: "Hyperliquid 主網", Testnet: "Hyperliquid 測試網" },
    hlUsdSend: (amount, destination) => `在 Hyperliquid 上傳送 ${amount} USDC 到 ${destination}`,
    hlWithdraw: (amount, destination) =>
      `經 Hyperliquid 跨鏈橋從 Hyperliquid 提領 ${amount} USDC 到 ${destination}`,
    hlWithdrawFee: "Hyperliquid 會收取提領手續費",
    hlSpotSend: (amount, token, destination) =>
      `在 Hyperliquid 上傳送 ${amount} 代幣 ${token} 到 ${destination}`,
    hlTokenId: "錢包無法核實代幣名稱，請核對其 id",
    hlClassTransfer: (amount, toPerp) =>
      toPerp
        ? `將 ${amount} USDC 從 Hyperliquid 現貨帳戶轉入永續帳戶`
        : `將 ${amount} USDC 從 Hyperliquid 永續帳戶轉入現貨帳戶`,
    hlDex: (dex) => (dex === "" ? "永續帳戶" : dex === "spot" ? "現貨帳戶" : `DEX ${dex}`),
    hlSendAsset: (amount, token, sourceDex, destination, destinationDex) =>
      `傳送 ${amount} 代幣 ${token}：從${sourceDex}到 ${destination} 的${destinationDex}`,
    hlSubAccount: (address) => `來自子帳戶 ${address}`,
    hlStakeDeposit: (hype) => `將 ${hype} HYPE 從現貨帳戶轉入質押`,
    hlStakeWithdraw: (hype) =>
      `將 ${hype} HYPE 從質押轉回現貨帳戶，經 Hyperliquid 的 7 天解除質押佇列後到帳`,
    hlDelegate: (hype, validator) => `將 ${hype} HYPE 委託給驗證者 ${validator}`,
    hlUndelegate: (hype, validator) => `從驗證者 ${validator} 取消委託 ${hype} HYPE`,
    hlApproveAgent: (agent, name) =>
      name === undefined ? `授權代理 ${agent}（未命名）` : `授權代理 ${agent}，名稱「${name}」`,
    hlAgentExpiry: (date) => `有效期至 ${date}（UTC）`,
    hlAgentNoExpiry: "名稱中沒有有效期：適用 Hyperliquid 的預設期限",
    hlAgentHeld: "代理金鑰由本錢包持有",
    hlAgentNotHeld: "代理金鑰不在本錢包中：持有者可以替此帳戶交易",
    hlAgentPowers:
      "該代理無需您確認即可替此帳戶及其子帳戶交易，並在 Hyperliquid 內轉移資金（包括存入金庫）；它不能提領或轉帳給其他帳戶。",
    hlBuilderFee: (builder, rate) => `允許 builder ${builder} 對每筆訂單收取最多 ${rate} 的費用`,
    pmOrderTitle: "確認訂單",
    pmExchange: (name, address) => `Polymarket ${name} ${address}`,
    pmProxyFunds: (maker) => `資金來自您的 Polymarket 代理錢包 ${maker}`,
    pmSafeFunds: (maker) => `資金來自您的 Polymarket Safe ${maker}`,
    pmDepositFunds: (maker) => `資金來自存款錢包 ${maker}；只有其擁有者的簽名才能使此訂單生效`,
    pmBuyShares: (shares, tokenId) => `買入至少 ${shares} 份結果代幣 ${tokenId}`,
    pmPayMax: (pusd, price) => `最多支付 ${pusd} pUSD（價格 ${price} pUSD/份）`,
    pmSellShares: (shares, tokenId) => `賣出 ${shares} 份結果代幣 ${tokenId}`,
    pmReceiveMin: (pusd, price) => `扣除費用前至少收到 ${pusd} pUSD（價格 ${price} pUSD/份）`,
    pmFeeSetAtMatch: "交易手續費由 Polymarket 在撮合時設定；此簽名不限制其金額",
    pmBuilder: (hex) => `Builder 代碼 ${hex}`,
    pmMetadata: (hex) => `訂單中繼資料 ${hex}`,
    pmAuthFor: (address) => `為 ${address} 建立或衍生 Polymarket API 憑證`,
    pmAuthTime: (date) => `時間 ${date}（UTC）`,
    pmAuthNonce: (nonce) => `憑證序號 ${nonce}`,
    pmAuthScope: "憑證用於驗證撤單等帳戶請求；每筆訂單仍需您的簽名",
    pmBatchHeader: (wallet, nonce, deadline) =>
      `Polymarket 存款錢包 ${wallet} 的第 ${nonce} 批呼叫，有效期至 ${deadline}（UTC）`,
    pmReceiveAt: (amount, to, recipient) =>
      `在 ${to}${recipient === "self" ? "（本錢包）" : recipient === "signer" ? "（您的帳戶）" : ""}收到 ${amount}`,
    pmRedeemWhole: (system, conditionId) =>
      `贖回您在 Polymarket ${system} 條件市場 ${conditionId} 的結果 0 與結果 1 的全部餘額`,
    pmRedeemShares: (shares, outcome, system, conditionId) =>
      `贖回 Polymarket ${system} 條件市場 ${conditionId} 結果 ${outcome} 的 ${shares} 份`,
    pmRedeemPayout: "pUSD 賠付金額由市場的鏈上決議決定，支付到本錢包；此簽名不固定其金額",
    pmMergeShares: (amount, system, conditionId) =>
      `將 Polymarket ${system} 條件市場 ${conditionId} 的結果 0 與結果 1 各 ${amount} 份合併為 ${amount} pUSD，支付到本錢包`,
    polymarketFunction:
      "錢包無法描述此 Polymarket 呼叫：Polymarket 抵押通道、抵押轉接器或 V2 Router 的未知函式或不合規參數",
    stakeCreate: (account, amount) => `建立質押帳戶 ${account}，存入 ${amount}`,
    stakeDelegate: (account, validator) => `將質押帳戶 ${account} 委託給驗證者 ${validator}`,
    stakeDeactivate: (account) => `解除質押 ${account}`,
    stakeWithdraw: (amount, account, to) => `從 ${account} 提取 ${amount} 到 ${to}`,
    stakeSplit: (amount, account, to) => `從質押帳戶 ${account} 拆分 ${amount} 到 ${to}`,
    lidoSubmit: (amount, receive) => `透過 Lido 質押 ${amount}，收到約 ${receive}`,
    lidoRequest: (amount, owner) => `申請提取 ${amount}，提款憑證 NFT 歸 ${owner}`,
    lidoClaim: (ids) => `領取 Lido 提款 ${ids}`,
    tronFreeze: (amount, resource) => `質押 ${amount} 以取得${resource}`,
    tronUnfreeze: (amount, resource) => `解除質押${resource}的 ${amount}，網路等待期結束後可提取`,
    tronDelegateResource: (resource, amount, receiver, lock) =>
      `將 ${amount} 質押產生的${resource}代理給 ${receiver}${lock}`,
    tronLockDefault: "，鎖定預設的 86400 個區塊（約 72 小時）",
    tronLock: (blocks, hours) => `，鎖定 ${blocks} 個區塊（約 ${hours} 小時）`,
    tronUndelegateResource: (resource, amount, receiver) =>
      `收回代理給 ${receiver} 的 ${amount} 質押所產生的${resource}`,
    tronWithdrawUnfrozen: "提取所有等待期已結束的解除質押 TRX",
    tronCancelUnfreeze: "取消所有未完成的解除質押（重新質押），並提取已到期的部分",
    tronClaimRewards: "領取投票獎勵到本帳戶",
    tronVoteHeader: "以下列投票取代本帳戶目前的全部投票：",
    tronVote: (count, witness) => `為超級代表 ${witness} 投 ${count} 票`,
    tronTakeover: (addresses) =>
      `帳戶接管：此交易將本帳戶的控制權交給 ${addresses.join("、")}，持有這些金鑰的人可以轉走全部資產。`,
    tronContract: (name) => `錢包不支援 TRON 合約類型 ${name}，無法顯示它的作用`,
    tronField: "交易含有錢包無法顯示的欄位",
    tronPermissionKind: { owner: "擁有者", witness: "見證人", active: "活躍" },
    tronPermission: (kind, name, threshold, keys, operations) =>
      `${kind}權限「${name}」：門檻 ${threshold}；金鑰 ${keys.map((k) => `${k.address}（權重 ${k.weight}）`).join("、")}${operations === undefined ? "" : operations.length === 0 ? "；不允許任何交易" : `；允許 ${operations.join("、")}`}`,
    tronPermissionId: (id) => `以本帳戶的權限 ${id} 簽署`,
    memoHeading: "備註：",
    memoData: (hex) => `備註資料 ${hex}`,
    memoLength: (n) => `備註 ${n} 位元組`,
    tronExpires: (datetime) => `${datetime}（UTC）後失效`,
    tronFeeLimit: (fee) => `能量費上限 ${fee}；另可能扣除頻寬費`,
    tronBandwidthFee: "可能扣除頻寬費或帳戶啟用費",
    tronResource: { bandwidth: "頻寬", energy: "能量", "tron-power": "TRON Power" },
    authAnyone: "任何持有此簽名的人都可以提交這筆轉帳",
    authOnlyRecipient: (to) => `只有 ${to} 可以提交這筆轉帳`,
    authWindow: (after, before) =>
      after !== undefined && before !== undefined
        ? `${after} 之後、${before} 之前有效（UTC）`
        : before === undefined
          ? after === undefined
            ? "無到期時間"
            : `${after} 之後有效（UTC），無到期時間`
          : `${before} 之前有效（UTC）`,
    authCancel: (nonce) => `取消未使用的轉帳授權 ${nonce}；不轉移資金`,
    morphoGrant: (x) =>
      `允許 ${x} 管理您在 Morpho 的部位：它可以提走您存入的資產和抵押品，並以您的抵押品借款，資金可轉到任何位址`,
    morphoRevoke: (x) => `撤銷 ${x} 管理您 Morpho 部位的權限`,
    aaveCredit: (x, amount) =>
      `允許 ${x} 以您的 Aave 信用借入最多 ${amount}：債務由您承擔，以您的抵押品擔保`,
    aaveRevoke: (x, asset) => `撤銷 ${x} 在 Aave 借入 ${asset} 的額度`,
    authorityUnverified: (c) => `錢包不認得合約 ${c}；它可能授予其他權限`,
    snapshotAlias: (x) => `允許 ${x} 以您的身分在 Snapshot 投票、發起提案和執行其他操作`,
    signatureDeadline: (date) => `此簽名在 ${date}（UTC）前可被使用`,
    fcAddKey: (key, fid) =>
      `向您的 Farcaster 帳戶新增簽署金鑰 ${key}（應用程式 fid ${fid} 請求）；在您移除前，它可以用您的身分發文、按讚和追蹤`,
    fcKeyRequest: (fid, key) =>
      `以應用程式 fid ${fid} 的身分為 Farcaster 使用者請求簽署金鑰 ${key}`,
    fiat24SendToAccount: (amount, account) =>
      `傳送 ${amount} 到 Fiat24 帳戶 #${account}（收款人是交易執行時該帳戶的持有者）`,
    fiat24Spender: { card: "（Fiat24 卡片）", deposit: "（Fiat24 儲值與兌換）" },
    fiat24Function:
      "錢包無法描述此 Fiat24 呼叫：Fiat24 合約的未知函式，或傳送到其他合約或網路的 Fiat24 函式",
    fiat24ReceiveAtRate: (symbol) => `按交易執行時 Fiat24 設定的匯率收到 ${symbol}——沒有最低金額`,
    fiat24ExactOut: (amount, pay) => `收到 ${amount}；按 Fiat24 設定的匯率支付 ${pay}`,
    fiat24Payout: (amount) => `以銀行轉帳出金 ${amount} 給 Fiat24 收款人`,
    fiat24PayoutPayee: (payee) => `Fiat24 收款人 ${payee}`,
    fiat24PayoutPurpose: (purposeId) => `用途 ${purposeId}`,
    fiat24PayoutReference: (ref) => `Fiat24 參考 ${ref}`,
    fiat24OpenAccount: (account) => `為此位址開立 Fiat24 帳戶 #${account}`,
    fiat24Grant:
      "這是一則 Fiat24 帳戶存取授權：到期前，任何持有此簽名的人都能讀取您的資料和卡片資訊，並修改卡片、收款人和您的電子郵件。錢包只簽署自行建構的 Fiat24 授權。",
    fiat24SessionTitle: "授權存取 Fiat24 帳戶",
    fiat24SessionBearer: (date) => `對簽署位址的 Fiat24 帳戶的持有人授權，有效期至 ${date}（UTC）`,
    fiat24SessionPower:
      "在此之前，持有者能讀取您的 Fiat24 資料、聯絡資訊和卡片資訊，並建立或修改卡片、收款人和您的電子郵件——也就是卡片一次性密碼的送達管道",
    fiat24SessionSigns: (message) => `簽署訊息：${message}`,
    clearApproval: (asset, id) => `清除 ${asset} #${id} 的單一授權`,
    delegateRevoked: (account) => `撤銷代幣帳戶 ${account} 的代理授權`,
  },
  spark: {
    titles: {
      transfer: "確認 Spark 轉帳",
      lightning: "確認閃電付款",
      exit: "確認提取到鏈上",
      onchain: "確認鏈上傳送",
      token: "確認代幣轉帳",
    },
    send: (sats, to) => `傳送 ${sats} sats 到 ${to}`,
    pay: (sats, hash) => `支付 ${sats} sats，付款雜湊 ${hash}`,
    payOpen: (hash) => `支付閃電發票，付款雜湊 ${hash}`,
    withdraw: (sats, address) => `提取 ${sats} sats 到 ${address}`,
    maxFee: (maxFee) => `最高手續費 ${maxFee} sats`,
    sendToken: (amount, token, to) => `傳送 ${amount} 個代幣 ${token} 到 ${to}`,
  },
  device: {
    clear: "裝置將完整顯示請求內容，請在裝置上核對",
    blind: "裝置無法完整顯示此請求，屬於盲簽",
  },
  cardText: {
    opName: {
      status: "卡片狀態",
      add: "新增卡片",
      accounts: "讀取帳戶",
      health: "卡片檢查",
      "change-access": "變更存取碼",
      erase: "清除卡片",
      create: "建立卡片錢包",
      transfer: "寫入卡片錢包",
      reseal: "重設存取碼",
      sign: "簽署",
    },
    tapRetry: (name) => `${name} — 再次感應卡片以繼續`,
    tapRetryCard: (name, card) => `${name} — 再次感應卡片 ${card} 以繼續`,
    tapHold: (name) => `${name} — 將 qntx 卡片靠近讀卡機`,
    tapHoldCard: (name, card) => `${name} — 將卡片 ${card} 靠近讀卡機`,
    accessCode: "輸入這張卡片的存取碼",
    accessCodeCard: (card) => `輸入卡片 ${card} 的存取碼`,
    lastAttempt: (base) => `${base} — 最後一次機會，輸入錯誤會清除這張卡片`,
    attemptsLeft: (base, remaining) => `${base} — 還剩 ${remaining} 次`,
    newAccessCode: "設定新的存取碼（8–64 個可列印字元；6–7 個需要再次輸入確認）",
    confirmShort: "存取碼較短 — 再次輸入以確認",
    confirmAgain: "再次輸入新的存取碼",
    shortId: "輸入卡片上印的短 ID",
    signAny: "感應一張 qntx 卡片以簽署",
    signCard: (card) => `感應卡片 ${card} 以簽署`,
    tampered: "有人曾在別處對這張卡片嘗試存取碼",
    unchanged: "存取碼未變更 — 舊存取碼仍然有效",
  },
  hyperliquidAgent: {
    title: "核准 Hyperliquid 代理",
    agent: (name, scope) => `Hyperliquid 交易代理「${name}」（${scope}）`,
    validUntil: (day) => `有效期至 ${day}`,
    budget: (notional) => `買入預算：${notional}（買單價格 × 數量之和，以各市場的報價幣計）`,
    leverage: (max) => `最大槓桿：${max}x`,
    capPerp: "最大數量，買與賣——永續：",
    capSpot: "最大數量，買與賣——現貨：",
    sells: "賣單可能以交易所接受的任何價格成交",
    remaining: (left) => `剩餘買入預算：${left}`,
  },
};
