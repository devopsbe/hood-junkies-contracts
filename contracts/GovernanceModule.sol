// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "./JROKToken.sol";

interface IStakingManagerGov {
    function getUserStakedTokens(address user) external view returns (uint256[] memory);
    function tokenBoundAccounts(uint256 tokenId) external view returns (address);
}

contract GovernanceModule is
    AccessControlUpgradeable,
    PausableUpgradeable,
    ReentrancyGuardUpgradeable,
    UUPSUpgradeable
{
    bytes32 public constant ADMIN_ROLE = keccak256("ADMIN_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");
    bytes32 public constant FOUNDER_ROLE = keccak256("FOUNDER_ROLE");

    JROKToken public jrokToken;

    uint256 public constant PROPOSAL_THRESHOLD = 100_000 ether;
    uint256 public constant VOTING_PERIOD = 3 days;
    uint256 public constant EXECUTION_DELAY = 2 days;
    uint256 public constant VOTING_DELAY = 1 days;
    uint256 public constant GRACE_PERIOD = 14 days; // H-5: Proposals expire after this window
    uint256 public constant INITIAL_PROPOSAL_BOND = 1_000_000 ether;
    uint256 public constant PROPOSAL_BOND_STEP = 100_000 ether;
    uint256 public constant PROPOSAL_BOND_FLOOR = 100_000 ether;
    uint256 private constant BPS_DENOMINATOR = 10_000;
    address public constant DEAD_ADDRESS = 0x000000000000000000000000000000000000dEaD;

    enum VoteType {
        Against,
        For,
        Abstain
    }

    enum ProposalState {
        Pending,
        Active,
        Defeated,
        Succeeded,
        Executed,
        Cancelled,
        Expired // H-5: new state
    }

    struct Proposal {
        uint256 id;
        address proposer;
        string title;
        string description;
        uint256 startTime;
        uint256 endTime;
        uint256 executionTime;
        uint256 forVotes;
        uint256 againstVotes;
        uint256 abstainVotes;
        bool executed;
        bool cancelled;
        bytes callData;
        address target;
    }

    mapping(uint256 => Proposal) public proposals;
    mapping(uint256 => mapping(address => bool)) public hasVoted;
    mapping(uint256 => mapping(address => VoteType)) public votes;
    uint256 public proposalCount;

    // Governance Rewards Pool
    uint256 public rewardsPool;
    mapping(uint256 => uint256) public proposalRewards;
    mapping(uint256 => uint256) public proposalTotalVotingWeight;
    mapping(uint256 => uint256) public proposalNonAdminVotingWeight;
    mapping(uint256 => mapping(address => uint256)) public voterWeights;
    mapping(uint256 => bool) public rewardsDistributable;
    mapping(uint256 => mapping(address => bool)) public rewardsClaimed;
    mapping(uint256 => bool) public rewardsReturned;
    mapping(uint256 => bool) public isDefeatedDistribution;

    // --- V2 Storage ---
    mapping(uint256 => uint256) public proposalSnapshot;
    uint256 public quorumBps;
    mapping(address => bool) public allowedTargets;
    address public stakingManager;
    address public nftContract;

    // --- V3 Storage: Junkie Wallet voting power snapshot (appended for UUPS upgrade safety) ---
    // H-4: Snapshot Junkie Wallet voting power at proposal creation for consistency
    mapping(uint256 => mapping(address => uint256)) public proposalTBASnapshot;

    // --- V4 Storage: founder-restricted executable proposals + proposer bond ---
    address public founder;
    address public buybackDestination;
    uint256 public currentProposalBond;
    mapping(uint256 => bool) public isSignalingProposal;
    mapping(uint256 => uint256) public proposalBondEscrow;
    mapping(uint256 => bool) public bondDistributed;

    event ProposalCreated(
        uint256 indexed proposalId,
        address indexed proposer,
        string title,
        uint256 startTime,
        uint256 endTime
    );
    event VoteCast(
        uint256 indexed proposalId,
        address indexed voter,
        VoteType support,
        uint256 weight
    );
    event ProposalExecuted(uint256 indexed proposalId);
    event ProposalCancelled(uint256 indexed proposalId);
    event RewardsPoolFunded(address indexed funder, uint256 amount, uint256 newTotal);
    event ProposalCreatedWithReward(uint256 indexed proposalId, uint256 rewardAmount);
    event VoterRewardClaimed(uint256 indexed proposalId, address indexed voter, uint256 amount);
    event FailedProposalRewardsReturned(uint256 indexed proposalId, uint256 amount);
    event DefeatedProposalRewardsDistributed(uint256 indexed proposalId, uint256 amount, uint256 eligibleVoterWeight);
    event AllowedTargetSet(address indexed target, bool allowed);
    event QuorumUpdated(uint256 oldQuorumBps, uint256 newQuorumBps);
    event StakingReferencesSet(address stakingManager, address nftContract);
    event ProposalExpired(uint256 indexed proposalId);
    event FounderUpdated(address indexed oldFounder, address indexed newFounder);
    event BuybackDestinationUpdated(address indexed oldDestination, address indexed newDestination);
    event SignalProposalCreated(uint256 indexed proposalId, address indexed proposer, string title);
    event ProposalBondPaid(uint256 indexed proposalId, address indexed proposer, uint256 amount);
    event ProposalBondDistributed(
        uint256 indexed proposalId,
        uint256 rewardsAmount,
        uint256 buybackAmount,
        uint256 burnAmount
    );
    event ProposalBondUpdated(uint256 oldBond, uint256 newBond);

    error ProposalThresholdNotMet();
    error ProposalNotFound();
    error VotingNotActive();
    error AlreadyVoted();
    error ProposalNotExecutable();
    error ExecutionFailed();
    error UnauthorizedCancellation();
    error InvalidTarget();
    error InsufficientRewardsPool();
    error NoRewardsToClaim();
    error RewardsAlreadyClaimed();
    error RewardsNotDistributable();
    error ProposalNotFailed();
    error RewardsAlreadyReturned();
    error ZeroAmount();
    error DidNotVote();
    error TargetNotAllowed();
    error InvalidQuorum();
    error NoVotingPower();
    error ProposalExpiredError();
    error FounderOnly();
    error BuybackDestinationUnset();
    error SignalingProposalCannotExecute();

    function initialize(address _jrokToken, address defaultAdmin) public initializer {
        __AccessControl_init();
        __Pausable_init();
        __ReentrancyGuard_init();
        __UUPSUpgradeable_init();

        _grantRole(DEFAULT_ADMIN_ROLE, defaultAdmin);
        _grantRole(ADMIN_ROLE, defaultAdmin);
        _grantRole(UPGRADER_ROLE, defaultAdmin);
        _grantRole(FOUNDER_ROLE, defaultAdmin);

        jrokToken = JROKToken(_jrokToken);
        founder = defaultAdmin;
        currentProposalBond = INITIAL_PROPOSAL_BOND;
    }

    function initializeV2(
        address _stakingManager,
        address _nftContract,
        uint256 _quorumBps,
        address[] calldata initialTargets
    ) public reinitializer(2) {
        require(_stakingManager != address(0) && _nftContract != address(0), "Zero address");
        require(_quorumBps >= 100 && _quorumBps <= 2000, "Quorum: 1-20%");

        stakingManager = _stakingManager;
        nftContract = _nftContract;
        quorumBps = _quorumBps;

        for (uint256 i = 0; i < initialTargets.length; i++) {
            allowedTargets[initialTargets[i]] = true;
            emit AllowedTargetSet(initialTargets[i], true);
        }

        emit StakingReferencesSet(_stakingManager, _nftContract);
        emit QuorumUpdated(0, _quorumBps);
    }

    function initializeV3(address _founder, address _buybackDestination) public reinitializer(3) {
        require(_founder != address(0), "Zero founder");
        require(_buybackDestination != address(0), "Zero buyback");

        founder = _founder;
        buybackDestination = _buybackDestination;

        _grantRole(FOUNDER_ROLE, _founder);

        if (currentProposalBond == 0) {
            currentProposalBond = INITIAL_PROPOSAL_BOND;
        }
    }

    function fundRewardsPool(uint256 amount) external onlyRole(ADMIN_ROLE) nonReentrant {
        if (amount == 0) revert ZeroAmount();
        
        jrokToken.transferFrom(msg.sender, address(this), amount);
        rewardsPool += amount;
        
        emit RewardsPoolFunded(msg.sender, amount, rewardsPool);
    }

    function propose(
        string calldata title,
        string calldata description,
        address target,
        bytes calldata callData
    ) external whenNotPaused returns (uint256) {
        if (msg.sender != founder || !hasRole(FOUNDER_ROLE, msg.sender)) revert FounderOnly();
        if (target == address(0)) revert InvalidTarget();
        if (!allowedTargets[target]) revert TargetNotAllowed();
        if (_getVotingPower(msg.sender) < PROPOSAL_THRESHOLD) revert ProposalThresholdNotMet();

        uint256 bondAmount = currentProposalBond;
        if (bondAmount > 0) {
            jrokToken.transferFrom(msg.sender, address(this), bondAmount);
        }

        uint256 proposalId = proposalCount++;
        Proposal storage proposal = proposals[proposalId];

        uint256 startTime = block.timestamp + VOTING_DELAY;

        proposal.id = proposalId;
        proposal.proposer = msg.sender;
        proposal.title = title;
        proposal.description = description;
        proposal.startTime = startTime;
        proposal.endTime = startTime + VOTING_PERIOD;
        proposal.executionTime = startTime + VOTING_PERIOD + EXECUTION_DELAY;
        proposal.target = target;
        proposal.callData = callData;

        proposalSnapshot[proposalId] = block.number;
        proposalBondEscrow[proposalId] = bondAmount;

        emit ProposalCreated(proposalId, msg.sender, title, proposal.startTime, proposal.endTime);
        emit ProposalBondPaid(proposalId, msg.sender, bondAmount);

        return proposalId;
    }

    function proposeSignal(
        string calldata title,
        string calldata description
    ) external whenNotPaused returns (uint256) {
        uint256 proposalId = proposalCount++;
        Proposal storage proposal = proposals[proposalId];

        uint256 startTime = block.timestamp + VOTING_DELAY;

        proposal.id = proposalId;
        proposal.proposer = msg.sender;
        proposal.title = title;
        proposal.description = description;
        proposal.startTime = startTime;
        proposal.endTime = startTime + VOTING_PERIOD;
        proposal.executionTime = 0;
        proposal.target = address(0);
        proposal.callData = "";

        isSignalingProposal[proposalId] = true;
        proposalSnapshot[proposalId] = block.number;

        emit ProposalCreated(proposalId, msg.sender, title, proposal.startTime, proposal.endTime);
        emit SignalProposalCreated(proposalId, msg.sender, title);
        return proposalId;
    }

    function proposeWithReward(
        string calldata title,
        string calldata description,
        address target,
        bytes calldata callData,
        uint256 rewardAmount
    ) external onlyRole(ADMIN_ROLE) whenNotPaused returns (uint256) {
        if (target == address(0)) revert InvalidTarget();
        if (!allowedTargets[target]) revert TargetNotAllowed();
        if (rewardAmount == 0) revert ZeroAmount();
        if (rewardAmount > rewardsPool) revert InsufficientRewardsPool();

        rewardsPool -= rewardAmount;

        uint256 proposalId = proposalCount++;
        Proposal storage proposal = proposals[proposalId];

        uint256 startTime = block.timestamp + VOTING_DELAY;

        proposal.id = proposalId;
        proposal.proposer = msg.sender;
        proposal.title = title;
        proposal.description = description;
        proposal.startTime = startTime;
        proposal.endTime = startTime + VOTING_PERIOD;
        proposal.executionTime = startTime + VOTING_PERIOD + EXECUTION_DELAY;
        proposal.target = target;
        proposal.callData = callData;

        proposalSnapshot[proposalId] = block.number;
        proposalRewards[proposalId] = rewardAmount;

        emit ProposalCreated(proposalId, msg.sender, title, proposal.startTime, proposal.endTime);
        emit ProposalCreatedWithReward(proposalId, rewardAmount);

        return proposalId;
    }

    /**
     * @notice Cast a vote on a proposal
     * @dev H-4: Uses snapshotted wallet votes. Junkie Wallet voting power is recorded at first vote
     *      and reused for subsequent voters to prevent manipulation between votes.
     */
    function castVote(uint256 proposalId, VoteType support) external whenNotPaused {
        if (proposalId >= proposalCount) revert ProposalNotFound();
        Proposal storage proposal = proposals[proposalId];
        if (block.timestamp < proposal.startTime || block.timestamp > proposal.endTime) {
            revert VotingNotActive();
        }
        if (hasVoted[proposalId][msg.sender]) revert AlreadyVoted();

        uint256 snapshotBlock = proposalSnapshot[proposalId];
        uint256 walletVotes = snapshotBlock > 0
            ? jrokToken.getPastVotes(msg.sender, snapshotBlock)
            : jrokToken.balanceOf(msg.sender);

        // H-4: Snapshot Junkie Wallet power on first access per voter per proposal
        uint256 walletBoundVotes = proposalTBASnapshot[proposalId][msg.sender];
        if (walletBoundVotes == 0) {
            walletBoundVotes = _calculateTBAVotingPower(msg.sender);
            if (walletBoundVotes > 0) {
                proposalTBASnapshot[proposalId][msg.sender] = walletBoundVotes;
            }
        }

        uint256 weight = walletVotes + walletBoundVotes;
        if (weight == 0) revert NoVotingPower();

        hasVoted[proposalId][msg.sender] = true;
        votes[proposalId][msg.sender] = support;

        voterWeights[proposalId][msg.sender] = weight;
        proposalTotalVotingWeight[proposalId] += weight;
        
        if (!hasRole(ADMIN_ROLE, msg.sender)) {
            proposalNonAdminVotingWeight[proposalId] += weight;
        }

        if (support == VoteType.For) {
            proposal.forVotes += weight;
        } else if (support == VoteType.Against) {
            proposal.againstVotes += weight;
        } else if (support == VoteType.Abstain) {
            proposal.abstainVotes += weight;
        }

        emit VoteCast(proposalId, msg.sender, support, weight);
    }

    function execute(uint256 proposalId) external whenNotPaused {
        if (proposalId >= proposalCount) revert ProposalNotFound();
        if (isSignalingProposal[proposalId]) revert SignalingProposalCannotExecute();
        Proposal storage proposal = proposals[proposalId];
        if (proposal.executed) revert ProposalNotExecutable();
        if (proposal.cancelled) revert ProposalNotExecutable();
        if (block.timestamp < proposal.executionTime) revert ProposalNotExecutable();

        ProposalState currentState = state(proposalId);
        // H-5: Reject expired proposals
        if (currentState == ProposalState.Expired) revert ProposalExpiredError();
        if (currentState != ProposalState.Succeeded) revert ProposalNotExecutable();

        proposal.executed = true;

        (bool success, ) = proposal.target.call(proposal.callData);
        if (!success) revert ExecutionFailed();

        _distributeProposalBond(proposalId);

        if (proposalRewards[proposalId] > 0) {
            rewardsDistributable[proposalId] = true;
        }

        emit ProposalExecuted(proposalId);
    }

    function claimVoterReward(uint256 proposalId) external nonReentrant {
        if (!rewardsDistributable[proposalId]) revert RewardsNotDistributable();
        if (!hasVoted[proposalId][msg.sender]) revert DidNotVote();
        if (rewardsClaimed[proposalId][msg.sender]) revert RewardsAlreadyClaimed();

        if (isDefeatedDistribution[proposalId] && hasRole(ADMIN_ROLE, msg.sender)) {
            revert NoRewardsToClaim();
        }

        uint256 voterWeight = voterWeights[proposalId][msg.sender];
        if (voterWeight == 0) revert NoRewardsToClaim();

        uint256 totalWeight;
        if (isDefeatedDistribution[proposalId]) {
            totalWeight = proposalNonAdminVotingWeight[proposalId];
        } else {
            totalWeight = proposalTotalVotingWeight[proposalId];
        }
        
        uint256 totalReward = proposalRewards[proposalId];

        uint256 reward = (totalReward * voterWeight) / totalWeight;
        if (reward == 0) revert NoRewardsToClaim();

        rewardsClaimed[proposalId][msg.sender] = true;

        jrokToken.transfer(msg.sender, reward);

        emit VoterRewardClaimed(proposalId, msg.sender, reward);
    }

    function cancel(uint256 proposalId) external {
        if (proposalId >= proposalCount) revert ProposalNotFound();
        Proposal storage proposal = proposals[proposalId];
        if (proposal.executed || proposal.cancelled) revert ProposalNotExecutable();

        if (msg.sender != proposal.proposer && !hasRole(ADMIN_ROLE, msg.sender)) {
            revert UnauthorizedCancellation();
        }

        proposal.cancelled = true;

        _returnRewardsToPool(proposalId);

        emit ProposalCancelled(proposalId);
    }

    function distributeDefeatedProposalRewards(uint256 proposalId) external {
        ProposalState currentState = state(proposalId);
        if (currentState != ProposalState.Defeated) revert ProposalNotFailed();
        if (rewardsDistributable[proposalId]) revert RewardsAlreadyReturned();
        
        uint256 rewardAmount = proposalRewards[proposalId];
        if (rewardAmount == 0) return;
        
        uint256 nonAdminWeight = proposalNonAdminVotingWeight[proposalId];
        if (nonAdminWeight == 0) {
            rewardsReturned[proposalId] = true;
            rewardsPool += rewardAmount;
            emit FailedProposalRewardsReturned(proposalId, rewardAmount);
            return;
        }
        
        rewardsDistributable[proposalId] = true;
        isDefeatedDistribution[proposalId] = true;
        
        emit DefeatedProposalRewardsDistributed(proposalId, rewardAmount, nonAdminWeight);
    }

    function _returnRewardsToPool(uint256 proposalId) internal {
        if (rewardsReturned[proposalId]) revert RewardsAlreadyReturned();
        
        uint256 rewardAmount = proposalRewards[proposalId];
        if (rewardAmount == 0) return;
        
        rewardsReturned[proposalId] = true;
        rewardsPool += rewardAmount;
        
        emit FailedProposalRewardsReturned(proposalId, rewardAmount);
    }

    function _distributeProposalBond(uint256 proposalId) internal {
        if (bondDistributed[proposalId]) return;

        uint256 bondAmount = proposalBondEscrow[proposalId];
        if (bondAmount == 0) return;
        if (buybackDestination == address(0)) revert BuybackDestinationUnset();

        // 100% of the forfeited bond goes to the Governance Safe (buybackDestination).
        // No rewards-pool / burn split — the Safe decides how to spend it.
        jrokToken.transfer(buybackDestination, bondAmount);

        bondDistributed[proposalId] = true;
        emit ProposalBondDistributed(proposalId, 0, bondAmount, 0);

        _decayProposalBond();
    }

    function _decayProposalBond() internal {
        uint256 oldBond = currentProposalBond;
        if (oldBond <= PROPOSAL_BOND_FLOOR) return;

        uint256 nextBond = oldBond > PROPOSAL_BOND_STEP ? oldBond - PROPOSAL_BOND_STEP : PROPOSAL_BOND_FLOOR;
        if (nextBond < PROPOSAL_BOND_FLOOR) {
            nextBond = PROPOSAL_BOND_FLOOR;
        }

        currentProposalBond = nextBond;
        emit ProposalBondUpdated(oldBond, nextBond);
    }

    /**
     * @notice Get proposal state
     * @dev L-2: Reverts for non-existent proposals instead of returning Pending.
     *      H-5: Adds Expired state for proposals past their grace period.
     */
    function state(uint256 proposalId) public view returns (ProposalState) {
        if (proposalId >= proposalCount) revert ProposalNotFound();
        Proposal memory proposal = proposals[proposalId];
        if (proposal.cancelled) return ProposalState.Cancelled;
        if (proposal.executed) return ProposalState.Executed;
        if (block.timestamp < proposal.startTime) return ProposalState.Pending;
        if (block.timestamp < proposal.endTime) return ProposalState.Active;

        uint256 totalVotes = proposal.forVotes + proposal.againstVotes + proposal.abstainVotes;
        uint256 requiredQuorum = (jrokToken.totalSupply() * quorumBps) / 10000;
        if (totalVotes < requiredQuorum) return ProposalState.Defeated;

        if (proposal.forVotes <= proposal.againstVotes) return ProposalState.Defeated;

        // H-5: Succeeded proposals expire after GRACE_PERIOD past executionTime
        if (block.timestamp > proposal.executionTime + GRACE_PERIOD) {
            return ProposalState.Expired;
        }

        return ProposalState.Succeeded;
    }

    /**
     * @notice Get active/succeeded proposals with bounded iteration
     * @dev M-4: Only scans the most recent 100 proposals to avoid gas limits
     */
    function getActiveProposals() external view returns (uint256[] memory) {
        uint256 maxScan = proposalCount > 100 ? 100 : proposalCount;
        uint256 startIdx = proposalCount > 100 ? proposalCount - 100 : 0;

        uint256[] memory active = new uint256[](maxScan);
        uint256 count = 0;

        for (uint256 i = startIdx; i < proposalCount; i++) {
            ProposalState currentState = state(i);
            if (currentState == ProposalState.Active || currentState == ProposalState.Succeeded) {
                active[count] = i;
                count++;
            }
        }

        uint256[] memory result = new uint256[](count);
        for (uint256 i = 0; i < count; i++) {
            result[i] = active[i];
        }

        return result;
    }

    function getRewardsPoolBalance() external view returns (uint256) {
        return rewardsPool;
    }

    function getProposalRewardInfo(uint256 proposalId) external view returns (
        uint256 totalReward,
        uint256 totalVotingWeight,
        uint256 nonAdminVotingWeight,
        bool isDistributable,
        bool areRewardsReturned,
        bool isDefeatedDist
    ) {
        return (
            proposalRewards[proposalId],
            proposalTotalVotingWeight[proposalId],
            proposalNonAdminVotingWeight[proposalId],
            rewardsDistributable[proposalId],
            rewardsReturned[proposalId],
            isDefeatedDistribution[proposalId]
        );
    }

    function calculateVoterReward(uint256 proposalId, address voter) external view returns (uint256) {
        if (!hasVoted[proposalId][voter]) return 0;
        if (rewardsClaimed[proposalId][voter]) return 0;
        if (!rewardsDistributable[proposalId]) return 0;
        
        if (isDefeatedDistribution[proposalId] && hasRole(ADMIN_ROLE, voter)) {
            return 0;
        }

        uint256 voterWeight = voterWeights[proposalId][voter];
        uint256 totalWeight;
        
        if (isDefeatedDistribution[proposalId]) {
            totalWeight = proposalNonAdminVotingWeight[proposalId];
        } else {
            totalWeight = proposalTotalVotingWeight[proposalId];
        }
        
        uint256 totalReward = proposalRewards[proposalId];

        if (totalWeight == 0) return 0;
        return (totalReward * voterWeight) / totalWeight;
    }

    // ============ V2: Voting Power ============

    function getVotingPower(address voter) external view returns (uint256) {
        return _getVotingPower(voter);
    }

    function getVotingPowerBreakdown(address voter) external view returns (
        uint256 walletVotes,
        uint256 walletBoundVotes,
        uint256 total
    ) {
        walletVotes = jrokToken.getVotes(voter);
        walletBoundVotes = _calculateTBAVotingPower(voter);
        total = walletVotes + walletBoundVotes;
    }

    function _getVotingPower(address voter) internal view returns (uint256) {
        return jrokToken.getVotes(voter) + _calculateTBAVotingPower(voter);
    }

    function _calculateTBAVotingPower(address voter) internal view returns (uint256) {
        if (stakingManager == address(0)) return 0;

        uint256[] memory stakedTokens = IStakingManagerGov(stakingManager).getUserStakedTokens(voter);
        uint256 total = 0;

        for (uint256 i = 0; i < stakedTokens.length; i++) {
            address junkieWallet = IStakingManagerGov(stakingManager).tokenBoundAccounts(stakedTokens[i]);
            if (junkieWallet != address(0)) {
                total += jrokToken.balanceOf(junkieWallet);
            }
        }

        return total;
    }

    // ============ V2: Admin Functions ============

    function setAllowedTarget(address target, bool allowed) external onlyRole(ADMIN_ROLE) {
        require(target != address(0), "Zero address");
        allowedTargets[target] = allowed;
        emit AllowedTargetSet(target, allowed);
    }

    function setQuorum(uint256 _quorumBps) external onlyRole(ADMIN_ROLE) {
        if (_quorumBps < 100 || _quorumBps > 2000) revert InvalidQuorum();
        uint256 old = quorumBps;
        quorumBps = _quorumBps;
        emit QuorumUpdated(old, _quorumBps);
    }

    function setStakingReferences(address _stakingManager, address _nftContract) external onlyRole(ADMIN_ROLE) {
        require(_stakingManager != address(0) && _nftContract != address(0), "Zero address");
        stakingManager = _stakingManager;
        nftContract = _nftContract;
        emit StakingReferencesSet(_stakingManager, _nftContract);
    }

    function setFounder(address _founder) external onlyRole(ADMIN_ROLE) {
        require(_founder != address(0), "Zero address");
        address oldFounder = founder;
        founder = _founder;
        _grantRole(FOUNDER_ROLE, _founder);
        if (oldFounder != address(0)) {
            _revokeRole(FOUNDER_ROLE, oldFounder);
        }
        emit FounderUpdated(oldFounder, _founder);
    }

    function setBuybackDestination(address _buybackDestination) external onlyRole(ADMIN_ROLE) {
        require(_buybackDestination != address(0), "Zero address");
        address oldDestination = buybackDestination;
        buybackDestination = _buybackDestination;
        emit BuybackDestinationUpdated(oldDestination, _buybackDestination);
    }

    function isExecutable(uint256 proposalId) external view returns (bool) {
        if (proposalId >= proposalCount) revert ProposalNotFound();
        return !isSignalingProposal[proposalId];
    }

    function quorumThreshold() external view returns (uint256) {
        return (jrokToken.totalSupply() * quorumBps) / 10000;
    }

    // ============ Pausable & Upgrade ============

    function pause() external onlyRole(ADMIN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(ADMIN_ROLE) {
        _unpause();
    }

    function _authorizeUpgrade(address newImplementation) internal override onlyRole(UPGRADER_ROLE) {}
}
