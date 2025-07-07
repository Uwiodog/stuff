document.addEventListener('DOMContentLoaded', () => {
    // Screen elements
    const campaignScreen = document.getElementById('campaign-screen');
    const chatScreen = document.getElementById('chat-screen');

    // Campaign screen elements
    const newCampaignNameInput = document.getElementById('new-campaign-name');
    const startNewCampaignBtn = document.getElementById('start-new-campaign-btn');
    const searchCampaignsInput = document.getElementById('search-campaigns');
    const pastCampaignsList = document.getElementById('past-campaigns-list');
    
    // Chat screen elements
    const backToCampaignsBtn = document.getElementById('back-to-campaigns');
    const currentCampaignTitle = document.getElementById('current-campaign-title');
    const storyLog = document.getElementById('story-log');
    const promptInput = document.getElementById('prompt-input');
    const sendButton = document.getElementById('send-button');
    const downloadStoryBtn = document.getElementById('download-story-btn');
    const undoButton = document.getElementById('undo-button');
    const lengthSlider = document.getElementById('length-slider');
    const sliderValueSpan = document.getElementById('slider-value');
    const injectorModal = document.getElementById('injector-modal');
    const injectorBtn = document.getElementById('injector-btn');
    const injectorCancelBtn = document.getElementById('injector-cancel-btn');
    const injectorSaveBtn = document.getElementById('injector-save-btn');
    const injectorTitle = document.getElementById('injector-title');
    const injectorDescription = document.getElementById('injector-description');

    let chatHistory = [];
    let currentCampaign = null;
    let allCampaigns = [];

    // --- Core Functions ---

    const lengthOptions = ['Short', 'Medium', 'Long'];
    lengthSlider.addEventListener('input', () => {
    sliderValueSpan.textContent = lengthOptions[lengthSlider.value];
    });

    const fetchCampaigns = async () => {
        try {
            const response = await fetch('/api/campaigns');
            allCampaigns = await response.json();
            renderCampaigns(allCampaigns);
        } catch (error) {
            console.error('Failed to fetch campaigns:', error);
        }
    };

    const renderCampaigns = (campaignsToRender) => {
        pastCampaignsList.innerHTML = '';
        if (campaignsToRender.length === 0) {
            pastCampaignsList.innerHTML = '<div class="campaign-item">No past campaigns found.</div>';
            return;
        }
        campaignsToRender.forEach(name => {
            const item = document.createElement('div');
            item.className = 'campaign-item';
            item.textContent = name;
            item.addEventListener('click', () => startOrLoadCampaign(name));
            pastCampaignsList.appendChild(item);
        });
    };

const undoLastTurn = async () => {
    if (!currentCampaign) return;

    try {
        const response = await fetch('/api/undo', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ campaignName: currentCampaign }),
        });

        if (!response.ok) throw new Error('Undo failed.');

        // The server sends back the new, shorter history
        chatHistory = await response.json();

        // Rerender the entire chat log
        storyLog.innerHTML = '';
        chatHistory.forEach((msg, index) => {
            const isLast = index === chatHistory.length - 1 && msg.role === 'assistant';
            addMessageToLog(msg.role, msg.content, isLast);
        });

    } catch (error) {
        console.error('Error undoing:', error);
    }
};

    const startOrLoadCampaign = async (campaignName) => {
    if (!campaignName) return;
    currentCampaign = campaignName;

    try {
        const response = await fetch('/api/campaigns/start', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ campaignName })
        });
        chatHistory = await response.json();

        currentCampaignTitle.textContent = currentCampaign;
        renderChatLog(); // Use the new helper function

        campaignScreen.classList.add('hidden');
        chatScreen.classList.remove('hidden');

    } catch (error) {
        console.error('Could not start campaign:', error);
        alert('Could not start campaign. Check the server console.');
    }
};

    const sendMessage = async () => {
    const message = promptInput.value.trim();
    if (!message || !currentCampaign) return;

    addMessageToLog('user', message);
    promptInput.value = '';
    sendButton.disabled = true;
    
    // Add a loading indicator (e.g., a simple text message or a spinner)
    const loadingMessageElement = addMessageToLog('system', 'AI is thinking...', false, 'loading'); // Add a new class for loading

    // Client-side timeout for fetch request (e.g., 30 seconds)
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), 100000); // 100 seconds timeout

    try {
        const lengthSetting = lengthOptions[lengthSlider.value].toLowerCase();
        const response = await fetch('/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ 
                message, 
                chatHistory, 
                campaignName: currentCampaign,
                responseLength: lengthSetting
            }),
            signal: controller.signal // Link the abort controller
        });

        clearTimeout(id); // Clear the timeout if the fetch completes

        if (!response.ok) {
            // Check for specific error statuses if needed (e.g., 400, 500)
            const errorText = await response.text(); // Get more detailed error from server
            throw new Error(`Server error: ${response.status} - ${errorText}`);
        }

        const data = await response.json();

        chatHistory = data.updatedHistory;
        renderChatLog();

    } catch (error) {
        // Remove loading message and replace with actual error
        if (loadingMessageElement && loadingMessageElement.parentNode) {
            loadingMessageElement.parentNode.removeChild(loadingMessageElement);
        }
        if (error.name === 'AbortError') {
            console.error('Fetch timed out:', error);
            addMessageToLog('system', 'The AI took too long to respond. Please try again.');
        } else {
            console.error('Error:', error);
            addMessageToLog('system', `Failed to get a response. Error: ${error.message}. Please check the server console.`);
        }
    } finally {
        sendButton.disabled = false;
        // Ensure loading message is gone even on success (renderChatLog handles this implicitly, but explicit removal might be safer)
        if (loadingMessageElement && loadingMessageElement.parentNode) {
            loadingMessageElement.parentNode.removeChild(loadingMessageElement);
        }
    }
};

// Modify addMessageToLog to allow for a 'loading' class
function addMessageToLog(role, message, isLastMessage = false, extraClass = '') {
    const messageElement = document.createElement('div');
    const roleMap = { 'user': 'You', 'narrative': 'You', 'assistant': 'AI', 'system': 'System' };
    const sender = roleMap[role] || 'System';

    messageElement.className = (role === 'user' || role === 'narrative') ? 'user-message' : `${role}-message`;
    if (extraClass) {
        messageElement.classList.add(extraClass);
    }

    let messageHTML = `<strong>${sender}:</strong> ${message.replace(/\n/g, '<br>')}`;

    if (role === 'assistant' && isLastMessage) {
        messageHTML += ` <button class="retry-btn" title="Retry"><i class="fas fa-redo"></i></button>`;
    }

    messageElement.innerHTML = messageHTML;
    storyLog.appendChild(messageElement);
    storyLog.scrollTop = storyLog.scrollHeight;

    // Return the element so it can be referenced for removal/update
    return messageElement;
}

const retryLastMessage = async () => {
    if (!currentCampaign || chatHistory.length < 2) return;

    // We only need to send the history up to the point of the retry
    const historyForRetry = chatHistory.slice(0, -2);
    sendButton.disabled = true;

    try {
        const lengthSetting = lengthOptions[lengthSlider.value].toLowerCase();
        const response = await fetch('/api/retry', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chatHistory: historyForRetry,
                campaignName: currentCampaign,
                responseLength: lengthSetting
            }),
        });
        if (!response.ok) throw new Error('Retry failed.');

        const data = await response.json();

        // The server now sends the complete, corrected history.
        // Replace our local version and re-render the whole log.
        chatHistory = data.updatedHistory;
        renderChatLog();

    } catch (error) {
        console.error('Error retrying:', error);
        addMessageToLog('system', 'Error retrying. Please check console.');
    } finally {
        sendButton.disabled = false;
    }
};


 function addMessageToLog(role, message, isLastMessage = false) {
    const messageElement = document.createElement('div');
    // Treat 'narrative' role the same as 'user' for display purposes
    const roleMap = { 'user': 'You', 'narrative': 'You', 'assistant': 'AI', 'system': 'System' };
    const sender = roleMap[role] || 'System';

    // Use 'user-message' class for both 'user' and 'narrative'
    messageElement.className = (role === 'user' || role === 'narrative') ? 'user-message' : `${role}-message`;

    let messageHTML = `<strong>${sender}:</strong> ${message.replace(/\n/g, '<br>')}`;

    if (role === 'assistant' && isLastMessage) {
        messageHTML += ` <button class="retry-btn" title="Retry"><i class="fas fa-redo"></i></button>`;
    }

    // --- THESE LINES WERE MISSING ---
    messageElement.innerHTML = messageHTML;
    storyLog.appendChild(messageElement);
    storyLog.scrollTop = storyLog.scrollHeight;
}

function renderChatLog() {
    storyLog.innerHTML = '';
    chatHistory.forEach((msg, index) => {
        const isLast = index === chatHistory.length - 1 && msg.role === 'assistant';
        addMessageToLog(msg.role, msg.content, isLast);
    });
}




const downloadStory = () => {
    if (!currentCampaign) {
        alert('No active campaign to download.');
        return;
    }
    window.location.href = `/api/download-story?campaignName=${currentCampaign}`;
};

    // --- Event Listeners ---

    startNewCampaignBtn.addEventListener('click', () => {
        startOrLoadCampaign(newCampaignNameInput.value.trim());
        newCampaignNameInput.value = '';
    });

    searchCampaignsInput.addEventListener('input', (e) => {
        const searchTerm = e.target.value.toLowerCase();
        const filteredCampaigns = allCampaigns.filter(name => name.toLowerCase().includes(searchTerm));
        renderCampaigns(filteredCampaigns);
    });

    backToCampaignsBtn.addEventListener('click', () => {
        chatScreen.classList.add('hidden');
        campaignScreen.classList.remove('hidden');
        fetchCampaigns(); // Refresh the list
    });

    storyLog.addEventListener('click', (e) => {
    if (e.target.closest('.retry-btn')) {
        retryLastMessage();
    }
    });

    downloadStoryBtn.addEventListener('click', downloadStory);
    sendButton.addEventListener('click', sendMessage);
    promptInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.ctrlKey) {
            sendMessage();
        }
    });

    undoButton.addEventListener('click', undoLastTurn);

    injectorBtn.addEventListener('click', () => {
    injectorModal.classList.remove('hidden');
});

injectorCancelBtn.addEventListener('click', () => {
    injectorModal.classList.add('hidden');
});

injectorSaveBtn.addEventListener('click', async () => {
    const title = injectorTitle.value.trim();
    const fileInput = document.getElementById('injector-file');
    const file = fileInput.files[0];

    if (!title || !file || !currentCampaign) {
        alert('A title and a .docx file are required.');
        return;
    }

    if (file.size > 10 * 1024 * 1024) { // 5MB check
        alert('File is too large. Please select a file smaller than 5MB.');
        return;
    }

    injectorSaveBtn.disabled = true;
    injectorSaveBtn.textContent = 'Uploading & Analyzing...';

    // Use FormData to send the file
    const formData = new FormData();
    formData.append('campaignName', currentCampaign);
    formData.append('title', title);
    formData.append('document', file); // 'document' must match the backend 'upload.single' name

    try {
        const response = await fetch('/api/inject-docx', {
            method: 'POST',
            body: formData, // No 'headers' needed, browser sets it for FormData
        });

        if (!response.ok) {
            const errorData = await response.json();
            throw new Error(errorData.error || 'Failed to inject document.');
        }

        alert('Document injected successfully!');
        injectorTitle.value = '';
        fileInput.value = ''; // Clear the file input
        injectorModal.classList.add('hidden');

    } catch (error) {
        console.error('Error injecting document:', error);
        alert(`Error: ${error.message}`);
    } finally {
        injectorSaveBtn.disabled = false;
        injectorSaveBtn.textContent = 'Save Memory';
    }
});
    // --- Initial Load ---
    fetchCampaigns();
});