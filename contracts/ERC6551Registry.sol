// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/proxy/Clones.sol";
import "./JunkieWallet.sol";

/**
 * @title ERC6551Registry
 * @notice Registry for creating Junkie Wallets (ERC-6551) for Hood Junkies NFTs
 * @dev Uses minimal clones for gas-efficient account creation
 */
contract ERC6551Registry {
    address public stakingManager;
    address public immutable deployer;

    event AccountCreated(
        address indexed account,
        address indexed implementation,
        uint256 chainId,
        address indexed tokenContract,
        uint256 tokenId,
        uint256 salt
    );

    error AccountCreationFailed();
    error NotStakingManager();
    error OnlyDeployer();
    error AlreadySet();

    constructor() {
        deployer = msg.sender;
    }

    /**
     * @notice Set the staking manager (can only be set once, only by deployer)
     */
    function setStakingManager(address _stakingManager) external {
        if (msg.sender != deployer) revert OnlyDeployer();
        if (stakingManager != address(0)) revert AlreadySet();
        stakingManager = _stakingManager;
    }

    /**
     * @notice Creates a Token Bound Account for an NFT
     * @param implementation The account implementation address
     * @param chainId The chain ID
     * @param tokenContract The NFT contract address
     * @param tokenId The NFT token ID
     * @param salt Unique salt for deterministic address
     * @param initData Initialization data (unused, kept for interface compatibility)
     */
    function createAccount(
        address implementation,
        uint256 chainId,
        address tokenContract,
        uint256 tokenId,
        uint256 salt,
        bytes calldata initData
    ) external returns (address) {
        if (stakingManager == address(0)) revert NotStakingManager();
        bytes32 finalSalt = keccak256(abi.encode(chainId, tokenContract, tokenId, salt));
        
        // Check if already deployed
        address predicted = Clones.predictDeterministicAddress(implementation, finalSalt);
        if (predicted.code.length > 0) return predicted;

        // Deploy clone
        address accountAddress = Clones.cloneDeterministic(implementation, finalSalt);
        if (accountAddress == address(0)) revert AccountCreationFailed();

        // Initialize the account with staking manager reference
        JunkieWallet(payable(accountAddress)).initialize(
            stakingManager,
            chainId,
            tokenContract,
            tokenId
        );

        emit AccountCreated(accountAddress, implementation, chainId, tokenContract, tokenId, salt);
        return accountAddress;
    }

    /**
     * @notice Computes the address of a Token Bound Account
     */
    function account(
        address implementation,
        uint256 chainId,
        address tokenContract,
        uint256 tokenId,
        uint256 salt
    ) external view returns (address) {
        bytes32 finalSalt = keccak256(abi.encode(chainId, tokenContract, tokenId, salt));
        return Clones.predictDeterministicAddress(implementation, finalSalt);
    }
}
