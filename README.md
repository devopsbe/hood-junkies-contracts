# Hood Junkies contracts

Solidity for the Hood Junkies protocol on Robinhood Chain (chain id `4663`). MIT licensed. This repository is the `mainnet-v1` source, the same code verified on [Blockscout](https://robinhoodchain.blockscout.com).

The NFT collection is minted on OpenSea. This repo is the protocol: JROK, rarity, Junkie Wallets (ERC-6551), staking, emissions, and the Furnace.

## Deployed contracts

Addresses are the proxies holders use. Implementation addresses are in [`deployments/4663.json`](deployments/4663.json).

| Contract | Address |
|----------|---------|
| [JROKToken](https://robinhoodchain.blockscout.com/address/0x9450c313CB8D774b87c4eED23d1d14356427FCd7#code) | `0x9450c313CB8D774b87c4eED23d1d14356427FCd7` |
| [EmissionsManager](https://robinhoodchain.blockscout.com/address/0x0Fd887ac715b35E54BA618FF86c08F3470c0E159#code) | `0x0Fd887ac715b35E54BA618FF86c08F3470c0E159` |
| [JunkieRegistry](https://robinhoodchain.blockscout.com/address/0xF0EcdE78a458526E641fF431f344fC00AcD35536#code) | `0xF0EcdE78a458526E641fF431f344fC00AcD35536` |
| [Staking](https://robinhoodchain.blockscout.com/address/0xAfA4b49ae0C8ea88a2Bd86dd3C7F7C44d5860990#code) | `0xAfA4b49ae0C8ea88a2Bd86dd3C7F7C44d5860990` |
| [Furnace](https://robinhoodchain.blockscout.com/address/0x8dB340841C69ea397656293971e03Fa0AF831c9F#code) | `0x8dB340841C69ea397656293971e03Fa0AF831c9F` |
| [ERC6551Registry](https://robinhoodchain.blockscout.com/address/0xE2E4D483753c86e4AF76029fFB710165e25d922f#code) | `0xE2E4D483753c86e4AF76029fFB710165e25d922f` |
| [JunkieWallet](https://robinhoodchain.blockscout.com/address/0x20c4AF2d1599E36ff8379E7d925548E480b16b9c#code) | `0x20c4AF2d1599E36ff8379E7d925548E480b16b9c` |
| [SaleSplitter](https://robinhoodchain.blockscout.com/address/0xBDb2Aa5f49244c94145e2Dc5396099E7dFdD41e6#code) | `0xBDb2Aa5f49244c94145e2Dc5396099E7dFdD41e6` |
| NFT (OpenSea) | `0x25A44b169cd2956c003B743C804a2811b393C4Bf` |

## Build and test

```bash
npm install
npm run compile
npm test
```

`npm test` runs the local Hardhat suite. The tests in `test/fork/` replay the launch against a fork of Robinhood Chain and stay skipped unless you set `FORK=1` and `ROBINHOOD_RPC_URL`.

The scripts under `scripts/` are the launch and keeper steps the fork tests call. They read `PRIVATE_KEY` from the environment. Do not point them at mainnet.

## License

[MIT](LICENSE)
