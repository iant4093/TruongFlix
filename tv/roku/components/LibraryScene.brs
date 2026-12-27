sub init()
    m.top.backgroundURI = ""
    m.top.backgroundColor = "0x141414ff"
    m.heading = m.top.findNode("heading")
    m.list = m.top.findNode("choices")
    m.defaultFocus = m.list.focusBitmapUri
    m.grid = m.top.findNode("posters")
    m.tabs = m.top.findNode("tabs")
    m.viewer = m.top.findNode("viewer")
    m.underline = m.top.findNode("underline")
    m.status = m.top.findNode("status")
    m.details = m.top.findNode("detail")
    m.player = m.top.findNode("player")
    if m.player.hasField("seekMode") then m.player.seekMode = "accurate"
    m.timer = m.top.findNode("timer")
    initSourceCheck()
    clearMenus()
    initHome()
    initTogether()
    initControls()
    initPlayers()
    initMusic()
    m.list.observeField("itemSelected", "choose")
    m.list.observeField("itemFocused", "titleHighlight")
    m.grid.observeField("itemSelected", "openTitle")
    m.grid.observeField("itemFocused", "highlight")
    m.player.observeField("state", "playerState")
    m.player.observeField("position", "positionChanged")
    m.timer.observeField("fire", "heartbeat")
    m.host = ""
    m.saved = []
    m.nearby = []
    m.serverName = ""
    m.serverId = ""
    m.retryToken = ""
    m.retry = false
    m.pairSecret = ""
    m.pairSlot = 0
    m.pairTimer = m.top.findNode("pairTimer")
    m.pairTimer.observeField("fire","pollPairing")
    m.tab = 0
    m.closing = ""
    m.cancelled = false
    m.managing = false
    home()
    request("server")
    m.update = createObject("roSGNode", "Request")
    m.update.route = "update"
    m.update.observeField("reply", "showUpdate")
    m.update.control = "RUN"
end sub

sub showUpdate()
    r = m.update.reply
    if r.ok and r.data <> ""
        m.top.findNode("update").text = "TruongFlix TV " + r.data + " available    ·    Install the latest Roku ZIP from GitHub."
    end if
    m.update = invalid
end sub

sub viewers()
    stopReceiver()
    leaveRoom()
    m.activity = invalid
    m.markerDraft = invalid
    clearMenus()
    m.key = ""
    m.query = ""
    m.collections = invalid
    resetBrowse()
    initNext()
    m.collectionIndex = 0
    m.viewer.text = ""
    m.search = ""
    m.tab = 0
    m.activeTab = 0
    m.shelf = ""
    m.index = 0
    clearMusic()
    m.grid.content = invalid
    m.top.findNode("artwork").uri = ""
    m.library = invalid
    clearHome()
    m.titles = []
    m.detail = invalid
    m.active = invalid
    m.status.text = ""
    names = []
    for each p in m.profiles
        name = p.name
        if p.locked then name += "    ·    PIN"
        names.push(name)
    end for
    profileChoices(names)
end sub

sub rows(title as string, labels as object, stage as string)
    m.stage = stage
    m.homeView.visible = false
    m.top.findNode("update").visible = stage = "home" or stage = "profiles"
    m.tabs.visible = false
    m.underline.visible = false
    m.grid.visible = false
    m.list.visible = true
    m.heading.visible = true
    m.heading.text = title
    m.details.visible = stage = "title" or stage = "surprise" or (stage = "panel" and m.menuHeader = true)
    m.list.focusBitmapUri = m.defaultFocus
    if m.details.visible
        m.heading.translation = [405,121]
        m.heading.width = 790
        m.list.translation = [405,346]
        m.list.itemSize = [780,54]
        m.list.numRows = 5
        detailLayout(stage)
    else
        m.heading.translation = [72,132]
        m.heading.width = 1100
        m.list.translation = [72,210]
        m.list.itemSize = [1100,61]
        m.list.numRows = 6
    end if
    list = createObject("roSGNode", "ContentNode")
    for each label in labels
        index = list.getChildCount()
        node = list.createChild("ContentNode")
        node.title = label
        if stage = "title" then listIcon(node, detailIcon(m.actions[index]))
    end for
    m.list.content = list
    m.list.jumpToItem = 0
    m.list.setFocus(true)
end sub

sub keyboard(title as string, action as string)
    dialog = createObject("roSGNode", "KeyboardDialog")
    m.input = action
    dialog.title = title
    dialog.buttons = ["Continue", "Cancel"]
    ' A long DNS name must not be silently truncated to a different host.
    if action = "host" or action = "newHost" then dialog.keyboard.textEditBox.maxTextLength = 300
    if action = "host" then dialog.text = m.host
    if action = "search" then dialog.text = m.search
    if action = "serverName"
        dialog.keyboard.textEditBox.maxTextLength = 64
        dialog.text = m.serverDraft.name
    end if
    dialog.keyboard.textEditBox.secureMode = action = "code" or action = "pin" or action = "adminPin" or action = "viewerPin"
    dialog.observeField("buttonSelected", "entered")
    m.top.dialog = dialog
end sub

sub entered()
    dialog = m.top.dialog
    value = dialog.text.trim()
    selected = dialog.buttonSelected
    dialog.close = true
    if selected <> 0 then return
    if m.input = "host" or m.input = "newHost"
        connectAddress(value)
    else if m.input = "serverName"
        editServerName(value)
    else if m.input = "adminPin" or m.input = "viewerPin" or m.input = "profileName"
        editorInput(value)
    else if m.input = "room"
        if value = "" then return
        if m.player.visible and m.settings.visible
            roomOption({kind:"roomJoin",code:ucase(value)})
        else if m.stage = "rooms"
            joinFromLibrary(value)
        end if
    else if m.input = "menu"
        menuInput(value)
    else if m.input = "songSearch"
        if value <> "" then selectSongs("Search", value)
    else if m.input = "search"
        resetBrowse()
        m.search = value
        m.activeTab = 5
        if value = "" then m.activeTab = 0
        m.tab = m.activeTab
        m.index = 0
        showLibrary()
    else if value = ""
        m.status.text = "Enter the code to continue."
    else if m.input = "code"
        request("login", {code: value})
    else
        request("unlock", {profile: m.profile.id, pin: value})
    end if
end sub

' Only one request owns this scene at a time. The final player write waits
' for the last heartbeat, then the server can release the stream.
sub request(route as string, body = invalid as dynamic, query = "" as string)
    if m.task <> invalid then return
    task = createObject("roSGNode", "Request")
    task.route = route
    if route <> "server/info" and route <> "login" and route <> "forget" and left(route,5) <> "pair/" then task.token = m.token
    task.host = m.host
    if route = "pair/start"
        m.pairSlot += 1
        task.previewSlot = m.pairSlot
    end if
    if route = "profiles"
        task.serverName = m.serverName
        task.serverId = m.serverId
    end if
    if route = "library" then task.profileId = m.profile.id
    task.query = query
    if body <> invalid then task.body = formatJson(body)
    if not m.song.visible and route <> "progress" and route <> "stop" and route <> "server" and route <> "pair/status" then m.status.text = "Loading…"
    m.task = task
    task.observeField("reply", "received")
    task.control = "RUN"
end sub

sub choose()
    if m.task <> invalid then return
    i = m.list.itemSelected
    if m.stage = "panel"
        chooseMenu(m.menuOffset + i)
    else if m.music <> invalid
        musicChoice(i)
    else if m.stage = "rooms"
        if i = 0
            keyboard("Watch Together code","room")
        else if i = 1
            request("together/rooms",invalid,m.query)
        else
            joinFromLibrary(m.rooms[i-2].code)
        end if
    else if m.stage = "manage" or m.stage = "editViewer" or m.stage = "devices" or m.stage = "revoke" or m.stage = "serverSettings"
        manageChoice(i)
    else if m.stage = "activity" or m.stage = "stopStream"
        activityChoice(i)
    else if m.stage = "otherPlayers"
        remoteChoice(i)
    else if browseChoice(i)
        return
    else if m.stage = "home"
        connectChoice(i)
    else if m.stage = "pair"
        endPairing()
    else if m.stage = "servers" or m.stage = "savedServer" or m.stage = "forgetServer"
        serverChoice(i)
    else if m.stage = "profiles"
        if i >= m.profiles.count()
            profileAction(i-m.profiles.count())
            return
        end if
        m.managing = false
        m.profile = m.profiles[i]
        m.key = ""
        if m.profile.locked
            keyboard("Profile PIN", "pin")
        else
            loadLibrary()
        end if
    else if m.stage = "shelves" or m.stage = "collections"
        resetBrowse()
        if m.stage = "collections"
            m.collectionIndex = i
            m.shelf = m.collections.groups[i].title
            m.activeTab = 4
        else
            m.shelf = m.library.rows[i].title
            m.activeTab = 3
        end if
        m.tab = m.activeTab
        m.index = 0
        showLibrary()
    else if m.stage = "continue"
        m.streak = 0
        if i = 0 then playItem(m.afterTitle, queuedResume(m.afterTitle)) else loadLibrary()
    else if m.stage = "title"
        titleChoice(i)
    end if
end sub

sub loadLibrary()
    m.query = "?profile=" + m.profile.id.toStr() + "&key=" + m.key
    request("library", invalid, m.query + "&tv=1")
end sub

sub received()
    r = m.task.reply
    if r.route = "play" then expireReceivedPlay()
    m.task = invalid
    route = r.route
    data = r.data
    if route = "tv" then stopMonitor()
    if left(route,5) = "pair/"
        pairingReply(r)
        return
    end if
    if route = "server"
        m.host = addressFor(data.host)
        m.receive = data.receive <> false
        m.saved = data.servers
        m.serverName = data.name
        m.serverId = data.id
        if m.host = ""
            home()
            findServers()
        else
            checkServer(data.token)
        end if
        return
    end if
    if route = "receive"
        m.cancelled = false
        viewers()
        m.list.jumpToItem = m.receiveCursor
        return
    end if
    if route = "forget"
        forgotten()
        return
    end if
    if route = "logout"
        m.cancelled = false
        m.retry = false
        m.retryToken = ""
        home()
        return
    end if
    if route = "progress" or route = "stop"
        playerReply(r)
        return
    end if
    if m.cancelled
        m.cancelled = false
        m.quickPlay = false
        m.status.text = ""
        if route = "admin/settings"
            if r.status = 401 or r.status = 403 then finishManagement() else settingsBack()
        end if
        if m.managing and (route = "unlock" or left(route,9) = "profiles/") then finishManagement()
        if route = "login" and r.ok
            m.token = data.token
            request("logout", {})
        end if
        if route = "profiles" and m.stage = "home" then retryServer()
        if route = "server/info" then home()
        if route = "together/join" and r.ok then sendLeave(data)
        if route = "play"
            finishCommand(false)
            if m.room <> invalid then leaveRoom()
            ' A replacement stream has already closed its player. The scene
            ' now owns focus and the underlying detail actions are stale.
            if m.top.hasFocus()
                if r.ok then m.closing = "return" else returnToLibrary()
            end if
            if r.ok then request("stop", {token: data.token})
        end if
        if m.stage = "library" then highlight()
        return
    end if
    if route = "server/info"
        serverChecked(r)
        return
    end if
    if route <> "music/library" and m.music <> invalid and left(route, 6) = "music/"
        if r.status = 401
            viewers()
            home()
            m.status.text = "Sign in again to reconnect."
        else
            musicReply(r)
        end if
        return
    end if
    if not r.ok
        if route = "play"
            finishCommand(false)
            if m.room <> invalid then leaveRoom()
            if m.top.hasFocus() and r.status <> 401 then returnToLibrary(false)
        end if
        m.quickPlay = false
        if r.status = 401 and route <> "login"
            viewers()
            m.retry = false
            m.retryToken = ""
            home()
            m.status.text = "Sign in again to reconnect."
        else if r.status = 429
            if route = "profiles" and m.stage = "home" then retryServer()
            m.status.text = "Please wait a moment and try again."
        else if route = "admin/settings"
            serverSettingsFailed(r)
        else if left(route,6) = "admin/"
            m.status.text = "Server activity unavailable. Check the server and your profile permissions."
        else if left(route,9) = "profiles/"
            if r.status = 403 then viewers()
            m.status.text = "Could not update profiles. Check the details or enter the admin PIN again."
            if r.message <> invalid and r.message <> "" then m.status.text = r.message
        else if route = "tv"
            m.menuPending = invalid
            m.status.text = "This action is unavailable. Check your profile and server settings."
            if r.message <> invalid and r.message <> "" then m.status.text = r.message
        else if route = "together/join"
            m.status.text = "Couldn’t join. Check your code or refresh the room list."
        else if route = "unlock"
            m.managing = false
            m.status.text = "Could not unlock this profile. Check the PIN."
        else if route = "profiles"
            retryServer()
        else if route = "login"
            m.status.text = "Could not sign in. Check the server address and access code."
        else
            m.status.text = "Could not open this item. Check the server and try again."
        end if
        return
    end if
    m.status.text = ""
    if route = "login"
        m.token = data.token
        request("profiles")
    else if route = "profiles"
        m.retry = false
        m.retryToken = ""
        m.saved = r.servers
        m.receive = m.saved[0].receive
        m.profiles = data
        viewers()
    else if route = "admin/settings"
        serverSettingsReply(data)
    else if route = "admin/status"
        m.activity = data
        showActivity()
    else if route = "admin/stop" or route = "admin/scan"
        m.activityCursor = 0
        activityRequest("status")
    else if left(route,9) = "profiles/" or (route = "unlock" and m.managing)
        manageReply(route,data)
    else if route = "unlock"
        m.key = data.key
        loadLibrary()
    else if route = "library"
        m.deviceQuality = r.device.quality
        m.audioDelay = r.device.audioDelay
        setLibrary(data)
        m.viewer.text = m.profile.name
        showLibrary()
        startReceiver()
    else if route = "together/rooms"
        browseRooms(data)
    else if route = "together/join"
        startRoom(data)
        playRoomTitle()
    else if route = "tv"
        menuReply(data)
    else if route = "shelves/browse"
        if m.stage = "title" and m.detailPage = "people"
            items = []
            for each id in data.keys
                if m.titleMap.doesExist(id) then items.push(m.titleMap[id])
            end for
            relatedTitles({items:items,heading:m.personName})
        else
            browseReply(data)
        end if
    else if route = "shelves/collections"
        m.collections = data
        openShelves(true)
    else if route = "music/library"
        loadMusic(data)
    else if route = "title"
        if m.quickPlay and data.play <> invalid
            m.quickPlay = false
            playItem(data.play, data.play.resume)
        else
            m.quickPlay = false
            if m.stage = "title" and m.detailPage = "related"
                m.titleStack.push({detail:m.detail,related:m.related,cursor:m.relatedCursor,parent:m.titleCursor})
                if m.titleStack.count() > 6 then m.titleStack.shift()
            end if
            m.detail = data
            showTitle()
        end if
    else if route = "mylist" or route = "watched"
        loadLibrary()
    else if route = "play"
        beginVideo(data)
    end if
end sub

function onKeyEvent(key as string, press as boolean) as boolean
    if not press then return false
    if m.trailer then return trailerKey(key)
    if m.player.visible then return videoKey(key)
    if m.song.visible then return audioKey(key)
    if m.sourceStream and m.task <> invalid
        if key = "back" then cancelOpening()
        return true
    end if
    if m.task <> invalid
        ' A confirmed save may already have reached the host.
        if m.task.route = "admin/settings" and m.stage = "serverSettings" then return true
        if key = "back" and m.task.route <> "server" and m.closing = ""
            m.cancelled = true
            m.status.text = "Returning…"
        end if
        return true
    end if
    if profileKey(key) then return true
    if m.sourcePanel.visible
        if key = "back" then menuBack()
        return true
    end if
    if m.stage = "panel" or m.stage = "menuGrid" then return menuKey(key)
    if m.music <> invalid then return musicKey(key)
    if m.stage = "library" and libraryKey(key) then return true
    if m.stage = "surprise" and key = "play" then return browseChoice(0)
    if m.stage = "title" and key = "play"
        playTitle(m.list.itemFocused)
        return true
    end if
    if key <> "back" then return false
    if m.stage = "pair"
        endPairing()
    else if m.stage = "otherPlayers"
        remoteBack()
    else if m.stage = "stopStream"
        showActivity()
    else if m.stage = "activity"
        m.activity = invalid
        libraryTools()
        m.list.jumpToItem = m.toolsCursor
    else if m.stage = "servers"
        if m.token <> "" then viewers() else home()
    else if m.stage = "savedServer"
        serverList("servers")
    else if m.stage = "forgetServer"
        serverActions()
    else if m.stage = "continue"
        loadLibrary()
    else if m.stage = "rooms"
        libraryTools()
        m.list.jumpToItem = m.toolsCursor
    else if m.stage = "filterValue"
        filterMenu()
    else if m.stage = "pickFrom"
        showSurprise()
    else if m.stage = "surprise" or m.stage = "tools" or m.stage = "filters"
        showLibrary()
    else if m.stage = "title"
        titleBack()
    else if m.stage = "shelves" or m.stage = "collections"
        showLibrary()
    else if m.stage = "library"
        viewers()
    else if m.stage = "profiles"
        ' Back exits; sign out is an explicit action and revokes this device.
        return false
    else
        return false
    end if
    return true
end function

sub saveChoice(changes as object)
    task = createObject("roSGNode", "Request")
    task.route = "sync"
    task.token = m.token
    task.host = m.host
    task.body = formatJson({profile:m.profile.id, key:m.key, changes:changes})
    m.writer = task
    task.control = "RUN"
end sub
