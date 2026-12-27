' The title screen and the player share the same remote commands and pages.
sub clearRemotes()
    m.resultTimer.control = "stop"
    if m.remoteJob <> invalid
        m.remoteJob.unobserveField("reply")
        m.remoteJob.control = "STOP"
        m.remoteJob = invalid
    end if
    m.remotePage = invalid
    m.remoteTarget = invalid
    m.remotePlayer = invalid
    m.remoteActions = []
    m.otherPlayers = []
end sub

sub remoteRows(page as string, heading as string, actions as object)
    m.remotePage = page
    m.remoteActions = actions
    if m.player.visible
        m.optionsHeading.text = heading
        m.menu = createObject("roSGNode","ContentNode")
        m.actions = []
        for each option in actions
            addOption(option.label,{kind:"remote"})
        end for
        showPlaybackMenu()
    else
        labels = []
        for each option in actions
            labels.push(option.label)
        end for
        rows(heading,labels,"otherPlayers")
        m.status.text = "Other devices must have the same profile open."
    end if
end sub

sub remoteRequest(route as string, body as object)
    m.remoteJob = playerRequest(route,body)
    m.remoteJob.observeField("reply","remoteReply")
    m.remoteJob.control = "RUN"
end sub

sub openRemotes(target as object)
    m.remoteTarget = target
    m.remoteCursor = m.list.itemFocused
    refreshPlayers()
end sub

sub refreshPlayers()
    remoteRows("loading","Looking for devices…",[{label:"Back",action:"back"}])
    remoteRequest("list",{})
end sub

sub playerList()
    actions = []
    for each item in m.otherPlayers
        label = item.name
        if item.state <> invalid then label += "    ·    " + item.state.title
        actions.push({label:label,action:"choose",player:item})
    end for
    actions.push({label:"Refresh devices",action:"refresh"})
    heading = "Other devices"
    if m.otherPlayers.count() = 0 then heading = "No devices available"
    remoteRows("list",heading,actions)
end sub

sub remoteControls()
    label = "Play on this device"
    if m.player.visible then label = "Move playback here"
    actions = [{label:label,action:"play"}]
    state = m.remotePlayer.state
    if state <> invalid
        if state.paused
            actions.push({label:"Resume    ·    "+state.title,action:"resume"})
        else
            actions.push({label:"Pause    ·    "+state.title,action:"pause"})
        end if
        actions.push({label:"Back 10 seconds",action:"seek",delta:-10})
        actions.push({label:"Forward 10 seconds",action:"seek",delta:10})
        actions.push({label:"Stop playback",action:"confirm"})
    end if
    remoteRows("controls",m.remotePlayer.name,actions)
end sub

sub remoteChoice(i as integer)
    if i < 0 or i >= m.remoteActions.count() then return
    item = m.remoteActions[i]
    if item.action = "back"
        remoteBack()
    else if item.action = "refresh"
        refreshPlayers()
    else if item.action = "choose"
        m.remotePlayer = item.player
        remoteControls()
    else if item.action = "confirm"
        remoteRows("confirm","Stop on "+m.remotePlayer.name+"?",[{label:"Cancel",action:"back"},{label:"Stop playback",action:"stop"}])
    else
        body = {id:m.remotePlayer.id,action:item.action}
        if item.action = "play"
            position = m.remoteTarget.resume
            if m.player.visible then position = snapshot().time
            if position = invalid or position < 0 then position = 0
            body.append({type:m.remoteTarget.type,mediaId:m.remoteTarget.id,position:position})
        else
            state = m.remotePlayer.state
            body.append({type:state.type,mediaId:state.id})
            if item.action = "seek"
                position = state.time + item.delta
                if state.duration > 0 and position > state.duration then position = state.duration
                if position < 0 then position = 0
                body.position = position
            end if
        end if
        m.remoteAction = item.action
        m.sendClock = createObject("roTimespan")
        remoteRows("waiting","Waiting for device…",[{label:"Back",action:"back"}])
        remoteRequest("send",body)
    end if
end sub

sub playerResult()
    if m.remotePage = "waiting" and m.remoteJob = invalid then remoteRequest("result",{command:m.commandId})
end sub

' A timeout or Back while waiting does not prove the other player stopped.
' Leave this video paused until the viewer explicitly presses Play.
sub holdUnconfirmedMove()
    if m.remotePage <> "waiting" or m.remoteAction <> "play" or not m.player.visible then return
    m.paused = true
    m.holdPause = true
end sub

sub remoteReply(event as object)
    if m.remoteJob = invalid or not event.getRoSGNode().isSameNode(m.remoteJob) then return
    r = event.getData()
    m.remoteJob = invalid
    if r.ok
        if r.route = "players/list"
            m.otherPlayers = r.data.players
            playerList()
            return
        else if r.route = "players/send"
            m.commandId = r.data.command
            m.resultTimer.control = "start"
            return
        else if r.data.status = "pending" and m.sendClock.totalMilliseconds() < 20000
            m.resultTimer.control = "start"
            return
        else if r.data.status = "ok"
            if m.remoteAction <> "play"
                refreshPlayers()
            else if m.player.visible
                ' The other player has confirmed playback. Only now stop ours.
                finishVideo("return")
            else
                name = m.remotePlayer.name
                remoteBack()
                m.status.text = "Playing on " + name
            end if
            return
        end if
    end if
    ' An older host may omit delivered. Only an explicit false proves that
    ' the receiver never saw an expired command.
    safe = r.ok and (r.data.status = "failed" or (r.data.status = "expired" and r.data.delivered = false))
    if not safe then holdUnconfirmedMove()
    remoteRows("failed","Device unavailable",[{label:"Refresh devices",action:"refresh"},{label:"Back",action:"back"}])
end sub

sub remoteBack()
    if m.remotePage = "controls"
        playerList()
    else if m.remotePage = "confirm"
        remoteControls()
    else
        holdUnconfirmedMove()
        clearRemotes()
        if m.player.visible
            openOptions()
        else if m.detailPage = "episode"
            showEpisode()
            m.list.jumpToItem = m.remoteCursor
        else
            showTitle(m.remoteCursor)
        end if
    end if
end sub
