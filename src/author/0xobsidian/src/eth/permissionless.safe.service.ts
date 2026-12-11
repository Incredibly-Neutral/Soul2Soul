
import { 
  toSafeSmartAccount,
} from "permissionless/accounts";
import { createSmartAccountClient } from "permissionless";
import { createPimlicoClient } from "permissionless/clients/pimlico";
import { createPublicClient, encodeFunctionData, hashMessage, http, keccak256, parseAbi, parseEther, toBytes, zeroAddress } from "viem";
import { privateKeyToAccount  } from "viem/accounts";
import { signSafeMessage, type SafeSignatureSigner } from "@s2s/soul2soul-shared";
import { IMainController } from "../main.ctrlr.js";
import { getChainId, getNetwork, getRPCUrl, getScanApi, getViemChainById, getViemChainByName } from "./chains.factory.js";
import { JsonRpcProvider } from "ethers";
import { createGasPriceFetcher, warmUpPimlico, isRealApiKey, GasPriceResult } from "./pimlico.gas.js";


const ENTRYPOINT_ADDRESS_V07 = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";

// Pinned Safe-account parameters. These are NOT free choices: the entry point
// selects the Safe4337Module that the Safe's initializer installs, and the
// initializer is the CREATE2 input — so all of it determines the counterfactual
// address. Leaving them to permissionless' defaults lets a dependency bump
// silently move every author's Safe (and invalidate stored `user.safe` values).
// Same version/addresses as author-cli's `author-safe.ts`.
const SAFE_VERSION = "1.5.0" as const;
const SAFE_ENTRY_POINT = { address: ENTRYPOINT_ADDRESS_V07, version: "0.7" } as const;
const SAFE_SINGLETON_L2 = "0xEdd160fEBBD92E350D4D398fb636302fccd67C7e" as const; // SafeL2 v1.5.0
const SAFE_PROXY_FACTORY = "0x14F2982D601c9458F93bd70B218933A6f8165e7b" as const;

interface InternalTransaction {
  contractAddress: `0x${string}`;
  from: string;
  to: string;
  value: string;
  gas: string;
  gasUsed: string;
  input: string;
  output: string;
  type: string;
  traceId: string;
}


export interface IPermissionlessSafeService {
  main: IMainController;
  chainId: number;
  signer: any;
  smartAccount: any;
  smartAccountClient: any;
  provider: any;
  address: `0x${string}`;

  updateSigner: (pk: string) => Promise<string>;
  signMessage: (message: string) => Promise<string>;
  asSafeSigner: () => SafeSignatureSigner;
  connectToFreshSafe: (salt: string) => Promise<string>;
  connectToExistingSafe: (safe_address: `0x${string}`) => Promise<string>;
  genericRead: (address: `0x${string}`, abi: string, method: string, args: string[]) => Promise<any>;
  genericTx: (address: `0x${string}`, abi: string, method: string, args: string[], deploy: boolean, wait?: boolean) => Promise<string>;
  batchGenericTx: (calls: Array<{ address: `0x${string}`; abi: string; method: string; args: any[]; }>) => Promise<string[]>;
  valueTx: (to: `0x${string}`, amount: string) => Promise<string>;
  getSafeAddress: (salt: string) => Promise<string>;
  isDeployed: () => Promise<boolean>;
  deploySafe: () => Promise<void>;

  // Typed data signing — EOA delegate, needed by neutralpress content signing
  signTypedData: (domain: any, types: any, message: any) => Promise<`0x${string}`>;
  asTypedDataSigner: () => any;
}

export class PermissionlessSafeService implements IPermissionlessSafeService {
  main: IMainController;
  chainId: number;
  signer: any;
  smartAccount: any;
  smartAccountClient: any;
  provider: any;
  publicClient: any;
  address!: `0x${string}`;

  private txMutex: Promise<void> = Promise.resolve();
  
  private pimlicoClient: any;

  private readonly getGasPrice: () => Promise<GasPriceResult>;

  constructor(main: IMainController, chain: string) {
    
    this.main = main;
    this.chainId = getChainId(chain);
    // console.log("CHAIN", chain, this.chainId)
    const rpc = getRPCUrl(this.chainId, main.plugin.settings.rpc_key);
    // const network = getNetwork(this.chainId);
    // this.provider = new JsonRpcProvider(rpc, network)
    
    this.publicClient = createPublicClient({
      chain: getViemChainByName(chain),
      transport: http(rpc)
    });

    this.pimlicoClient = createPimlicoClient({
      transport: http(`https://api.pimlico.io/v2/${this.chainId}/rpc?apikey=${main.plugin.settings.pimlico_key}`, { timeout: 8000 }),
      entryPoint: {
        address: ENTRYPOINT_ADDRESS_V07,
        version: "0.7",
      },
    });

    // Short-TTL gas-price cache + in-flight dedupe: N concurrent publishes
    // share ONE Pimlico request, and a recent result is reused within the TTL.
    this.getGasPrice = createGasPriceFetcher(() => this.pimlicoClient.getUserOperationGasPrice());

    // Best-effort warm-up so the first real gas-price call doesn't touch a
    // cold/stale pooled socket (intermittent TimeoutError on Base). Only fire
    // a real network call when a genuine API key is present — a dummy/empty
    // key (tests, unconfigured plugin) must not hit the network at init.
    if (isRealApiKey(main.plugin.settings.pimlico_key)) {
      warmUpPimlico(this.pimlicoClient);
    }
  }

  async updateSigner(pk: string) {
    this.signer = await privateKeyToAccount(pk as `0x${string}`);
    return this.signer.address;
  }

  /**
   * Sign as the Safe, never as the owner EOA.
   *
   * The request message becomes an ERC-1271 Safe signature: the digest of
   * `hashMessage(message)`, signed by this plugin's owner key and packed the
   * way the Safe's fallback handler expects. The press verifies it with
   * `isValidSignature`, so `msg.sender` and the proof name the same address.
   */
  async signMessage(message: string): Promise<string> {
    return this.signDigest(hashMessage(message));
  }

  /** The Safe as a `SafeSignatureSigner` — the manuscript proof path. */
  asSafeSigner(): SafeSignatureSigner {
    return {
      safe: this.address,
      sign: (digest) => this.signDigest(digest),
    };
  }

  /**
   * A packed ERC-1271 signature over `digest`, from the one owner key this
   * plugin holds. Refuse a Safe that asks for more signatures than one, naming
   * the threshold: the remaining signatures live in the Safe app.
   */
  private async signDigest(digest: string): Promise<string> {
    const threshold = await this.safeThreshold();
    if (threshold > 1) {
      throw new Error(
        `the author Safe ${this.address} requires ${threshold} signatures and this plugin holds one — collect the other signature${threshold === 2 ? "" : "s"} in the Safe app, then publish again`,
      );
    }
    return signSafeMessage({
      owners: [
        {
          address: this.signer.address,
          // The eth_sign form: a personal signature over the SafeMessage hash.
          // signSafeMessage applies Safe's +4 to `v`.
          sign: (hash) => this.signer.signMessage({ message: { raw: hash as `0x${string}` } }),
        },
      ],
      chainId: this.chainId,
      safe: this.address,
      digest,
      threshold,
    });
  }

  private async safeThreshold(): Promise<number> {
    const threshold = await this.publicClient.readContract({
      address: this.address,
      abi: parseAbi(["function getThreshold() view returns (uint256)"]),
      functionName: "getThreshold",
    });
    return Number(threshold);
  }
  
  async isDeployed(address?: string): Promise<boolean> {
    try {
        // Use provided address or default to current smart account address
        const checkAddress = address || this.address;
        
        if (!checkAddress) {
            console.log("No address to check");
            return false;
        }
        
        // console.log("Checking if Safe is deployed:", checkAddress);
        
        // Get the bytecode at the address
        const code = await this.publicClient.getBytecode({ 
            address: checkAddress as `0x${string}`
        });
        
        // If there's no code or just '0x', the contract is not deployed
        const deployed = code !== undefined && code !== '0x' && code.length > 2;
        
        // console.log("Safe deployment status:", deployed);
        return deployed;
        
    } catch (error: any) {
        console.error("Error checking deployment status:", error.message);
        return false;
    }
  }

  async deploySafe () {

    await this.valueTx(zeroAddress,"0")

    // console.log(`🚀 Deploying fresh Safe at ${this.address}...`);
    // const deployGasPrice = await this.pimlicoClient.getUserOperationGasPrice();
    
    // const deployTx = await this.smartAccountClient.sendTransaction({
    //   to: this.address as `0x${string}`,
    //   data: "0x",
    //   value: 0n,
    //   maxFeePerGas: deployGasPrice.fast.maxFeePerGas,
    //   maxPriorityFeePerGas: deployGasPrice.fast.maxPriorityFeePerGas,
    // });
    
    // console.log(`✅ Deployment tx sent: ${deployTx}`);
    
    // await this.pimlicoClient.waitForUserOperationReceipt({
    //   hash: deployTx as `0x${string}`,
    // });
    // console.log(`✅ Safe deployed and confirmed at ${this.address}`);

  }

  async connectToFreshSafe(salt: string) {

      const smartAccount = await toSafeSmartAccount({
        client: this.publicClient,
        owners: [this.signer],
        threshold: 1n,
        version: SAFE_VERSION,
        entryPoint: SAFE_ENTRY_POINT,
        saltNonce: BigInt(keccak256(toBytes(salt))),
        safeSingletonAddress: SAFE_SINGLETON_L2, // SafeL2 v1.5.0 on Base
        safeProxyFactoryAddress: SAFE_PROXY_FACTORY
      });

    return await this.setSafe(smartAccount);
    
  }

  async connectToExistingSafe(safe_address: `0x${string}`) {

    const smartAccount = await toSafeSmartAccount({
      client: this.publicClient,
      owners: [this.signer], 
      threshold: 1n,
      version: SAFE_VERSION,
      entryPoint: SAFE_ENTRY_POINT,
      address: safe_address, 
      safeSingletonAddress: SAFE_SINGLETON_L2, // SafeL2 v1.5.0 on Base
      // safeProxyFactoryAddress: SAFE_PROXY_FACTORY
    });

    return await this.setSafe(smartAccount);

  }

  async setSafe(smartAccount: any): Promise<`0x${string}`> {

    this.smartAccount = smartAccount
  
    this.smartAccountClient = await createSmartAccountClient({
      account: smartAccount,
      chain: getViemChainById(this.chainId),
      bundlerTransport: http(`https://api.pimlico.io/v2/${this.chainId}/rpc?apikey=${this.main.plugin.settings.pimlico_key}`),
      paymaster: this.pimlicoClient,
      
    });

    this.address = smartAccount.address;
    return this.address;
  }

  async getSafeAddress(salt: string): Promise<`0x${string}`> {

    // Predict the same address connectToFreshSafe would deploy: same pinned
    // version/entry point/singleton/factory (omitting any of them falls back to
    // permissionless' defaults, which are the L1 singleton for 1.5.0 and thus a
    // different address).
    const tempAccount = await toSafeSmartAccount({
      client: this.publicClient,
      owners: [this.signer],
      threshold: 1n,
      version: SAFE_VERSION,
      entryPoint: SAFE_ENTRY_POINT,
      saltNonce: BigInt(keccak256(toBytes(salt))),
      safeSingletonAddress: SAFE_SINGLETON_L2,
      safeProxyFactoryAddress: SAFE_PROXY_FACTORY,
    });
        
    return tempAccount.address;
  }


  async genericRead(address: `0x${string}`, abi: string, method: string, args: string[]): Promise<any> {
    let retries = 1;
    while (retries > 0) {
        try {
            // console.log("🔍 Reading:", method, "from", address, "with args:", args);
            
            const result = await this.publicClient.readContract({
                address: this.ensureHex(address),
                abi: JSON.parse(abi),
                functionName: method,
                args: args,
            });
            
            // console.log("📖 Read result:", result);
            return result;
        } catch (error: any) {
            retries--;
            // console.log(`❌ RPC read failed:`, error.message || error);
            if (retries === 0) throw error;
            // console.log(`Retrying... (${retries} attempts left)`);
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
    }
  }

  async genericTx(address: `0x${string}`, abi: string, method: string, args: string[], deploy: boolean, wait = false ): Promise<string> {


    console.log("🔧 genericTx called:", { address, method, args: JSON.stringify(args) });

    const data = encodeFunctionData({
        abi: JSON.parse(abi),
        functionName: method,
        args: args,
    });

    // console.log("📝 Encoded data:", data);

    const gasPrice = await this.getGasPrice();

    // console.log("📤 About to call sendTransaction...");
    
    const txHash = await this.smartAccountClient.sendTransaction({
        to: address as `0x${string}`,
        data,
        value: 0n,
        maxFeePerGas: gasPrice.fast.maxFeePerGas,     
        maxPriorityFeePerGas: gasPrice.fast.maxPriorityFeePerGas,
    });

    console.log("✅ sendTransaction returned txHash:", txHash, "for method:", method);
    
    
    if (wait) {
        // Wait for the actual transaction receipt (not user operation)

        await  this.publicClient.waitForTransactionReceipt({ 
            hash: txHash as `0x${string}`,
            confirmations: 1 
        });
        console.log("Transaction confirmed:", txHash);
    }

    if (!deploy) {
      // For non-deployment transactions, just return the tx hash
      return txHash;
    }

    // For deployment transactions, extract the deployed contract address
    return await this.extractDeployedAddress(txHash);
  }

  async valueTx(to: `0x${string}`, amount: string): Promise<string> {

    const gasPrice = await this.getGasPrice();

    const txHash = await this.smartAccountClient.sendTransaction({
      to: to as `0x${string}`,
      value: parseEther(amount),
      maxFeePerGas: gasPrice.fast.maxFeePerGas,     
      maxPriorityFeePerGas: gasPrice.fast.maxPriorityFeePerGas
    });

    return txHash;
  }


  async batchGenericTx(calls: Array<{
      address: `0x${string}`;
      abi: string;
      method: string;
      args: any[];
      deploy?: boolean; // ← Add this
  }>): Promise<string[]> {
      console.log("🔧 Executing", calls.length, "transactions sequentially");
      
      const results: string[] = [];
      
      for (const call of calls) {
          let result: string;
          
          await (this.txMutex = this.txMutex.then(async () => {
              console.log("📤 Executing:", call.method);
              
              result = await this.genericTx(
                  call.address,
                  call.abi,
                  call.method,
                  call.args,
                  call.deploy ?? false, // ← Use the deploy flag from call
                  true
              );
              
              console.log("✅ Completed:", call.method, "->", result);
          }));
          
          results.push(result!);
      }
      
      return results;
  }

  // Extracts ModuleCreated(address indexed safe, address indexed module) from topic[2]
  private async extractDeployedAddressFromLogs(txHash: string): Promise<string> {
      console.log("📦 Getting receipt via RPC for tx:", txHash);

      let attempts = 0;
      const maxAttempts = 12;

      while (attempts < maxAttempts) {
          try {
              const chain = getViemChainById(this.chainId);
              if (!chain) throw new Error("No chain config for id: " + this.chainId);

              const provider = this.publicClient;
              const receipt = await provider!.getTransactionReceipt({ hash: txHash as `0x${string}` });

              // ModuleCreated emits: keccak(ModuleCreated,safe,module) as log.topics[0]
              // module/proposal address is topic[2]
              const moduleCreatedSelector = keccak256(toBytes("ModuleCreated(address,address)"));
              const deploymentModuleSelector = keccak256(toBytes("ModuleCreated(address,address,address)"));

              for (const log of receipt.logs) {
                  if (log.topics && log.topics.length >= 3) {
                      const selector = log.topics[0];
                      if (selector === moduleCreatedSelector || selector === deploymentModuleSelector) {
                          const module = "0x" + log.topics[2].slice(26);
                          console.log("✅ Found ModuleCreated event:", module);
                          return module;
                      }
                  }
              }

              console.log("⏳ ModuleCreated not yet indexed, retrying...");
              await new Promise((resolve) => setTimeout(resolve, 3000));
          } catch (err: any) {
              console.log("⚠️ Receipt error (attempt " + (attempts + 1) + "/" + maxAttempts + "):", err.message);
              await new Promise((resolve) => setTimeout(resolve, 3000));
          }
          attempts++;
      }

      throw new Error("Failed to get deployed address from logs for tx: " + txHash);
  }

  private async extractDeployedAddress(txHash: string): Promise<string> {
      console.log("🔍 [START] Extracting deployed address from tx:", txHash);
      const result = await this.extractDeployedAddressFromLogs(txHash);
      console.log("✅ [END] Extracted address:", result, "for tx:", txHash);
      return result;
  }

// ALSO WORKS WHEN SAFE DEPLOYMENT IS PART OF TX AS ITS THR SAFES FIRST 
 private async extractFromInternalTransactions(
      txHash: string, 
      safeAddress?: `0x${string}`
  ): Promise<string> {
      console.log("🔄 Querying internal transactions...");
      console.log("🔍 Safe address to filter:", safeAddress);  // ✅ ADD THIS
      console.log("🔍 this.address:", this.address);           // ✅ ADD THIS
      
      let attempts = 0;
      const maxAttempts = 16;
      
      while (attempts < maxAttempts) {
          const response: any = await this.getInternalTransactions(
              this.chainId,
              txHash,
              this.main.plugin.settings.etherscan_key
          );
          


          const txs = Array.isArray(response) ? response : response?.result || [];
          
          if (Array.isArray(txs) && txs.length > 0) {
              const deployedContracts = txs.filter(tx => 
                  tx.contractAddress && tx.contractAddress !== ""
              );
              
              console.log("📋 Deployed contracts:", deployedContracts.length);
              deployedContracts.forEach(tx => {
                  const isSafe = tx.contractAddress.toLowerCase() === safeAddress?.toLowerCase();
                  console.log("  -", tx.contractAddress, isSafe ? "← SAFE (filter)" : "← candidate");
              });
              
              // ✅ If only ONE deployment, return it (even if it's the Safe)
              if (deployedContracts.length === 1) {
                  console.log("✅ Single deployment:", deployedContracts[0].contractAddress);
                  return deployedContracts[0].contractAddress;
              }
              
              // ✅ If MULTIPLE deployments, filter out Safe and return the other
              if (deployedContracts.length > 1) {
                  const nonSafeDeployment = deployedContracts.find(tx => {
                      const matches = tx.contractAddress.toLowerCase() === safeAddress?.toLowerCase();
                      console.log(`  🔍 Checking ${tx.contractAddress}: matches safe? ${matches}`);  // ✅ ADD THIS
                      return !matches;  // Return ones that DON'T match
                  });
                  
                  if (nonSafeDeployment) {
                      console.log("✅ Found non-Safe deployment:", nonSafeDeployment.contractAddress);
                      return nonSafeDeployment.contractAddress;
                  }
              }
          }
          
          await new Promise((resolve) => setTimeout(resolve, 3000));
          attempts++;
      }

      throw new Error("Failed to extract deployed contract address");
  }

  async getInternalTransactions(
    chainId: number, 
    txHash: string, 
    apiKey: string
    ): Promise<InternalTransaction[]> {

      const baseUrl = getScanApi(chainId);
      
      const url = `${baseUrl}&module=account&action=txlistinternal&txhash=${txHash}&apikey=${apiKey}`;

      console.log(url)
      
      try {
          const response = await fetch(url);
          const data = await response.json();
          return data.result || [];
      } catch (error) {
          // console.error('Failed to fetch internal transactions:', error);
          return [];
      }
  }

//   private async extractAllDeployedAddresses(txHash: string): Promise<string[]> {
//     console.log("🔍 Extracting all deployed addresses from tx:", txHash);
    
//     let attempts = 0;
//     const maxAttempts = 9;
    
//     while (attempts < maxAttempts) {
//         attempts++;
        
//         const response: any = await this.getInternalTransactions(
//             this.chainId,
//             txHash,
//             this.main.plugin.settings.etherscan_key
//         );
        
//         const txs = Array.isArray(response) ? response : response?.result || [];
        
//         if (Array.isArray(txs) && txs.length > 0) {
//             const deployedAddresses = txs
//                 .filter(tx => tx.contractAddress && tx.contractAddress !== "")
//                 .map(tx => tx.contractAddress);
            
//             if (deployedAddresses.length > 0) {
//                 console.log("✅ Found", deployedAddresses.length, "deployed contracts:", deployedAddresses);
//                 return deployedAddresses;
//             }
//         }
        
//         if (attempts < maxAttempts) {
//             await new Promise(resolve => setTimeout(resolve, 3000));
//         }
//     }
    
//     throw new Error(`Failed to extract deployed addresses for tx: ${txHash}`);
// }


  // private getRPC(): string {
  //   // Your existing RPC logic
  //   return "";
  // }

    // ── Typed data signing (EOA delegate) ──
    //
    // Neutralpress still passes a `TypedDataSigner` to buildSignedContentItem
    // because that argument is required, but the manuscript proof goes through
    // `asSafeSigner()` and this EOA signature is never used as one.

  signTypedData(
    domain: any,
    types: any,
    message: any,
  ): Promise<`0x${string}`> {
    // Signer is an EOA — signTypedData is available
    return this.signer.signTypedData({
      domain,
      types,
      message,
      primaryType: Object.keys(types)[0] || "",
    });
  }

  asTypedDataSigner() {
    const self = this;
    return {
      signTypedData(
        domain: Record<string, unknown>,
        types: Record<string, { name: string; type: string }[]>,
        value: Record<string, unknown>,
      ) {
        return self.signer.signTypedData({
          domain,
          types,
          message: value,
          primaryType: Object.keys(types)[0] || "",
        });
      },
      getAddress() {
        return self.signer.address;  // EOA — the actual signer of the EIP-712 message
      },
    };
  }

    // Helper function to ensure proper 0x prefixed hex string format
  private ensureHex(value: string): `0x${string}` {
    if (!value) throw new Error("Empty value provided");
    
    // Remove any existing 0x prefix and convert to lowercase
    const cleaned = value.replace(/^0x/i, '').toLowerCase();
    
    // Validate it's a valid hex string
    if (!/^[0-9a-f]*$/.test(cleaned)) {
      throw new Error(`Invalid hex string: ${value}`);
    }
    
    return `0x${cleaned}` as `0x${string}`;
  }
}