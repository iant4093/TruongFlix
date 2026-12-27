' A device exists only while a regular profile is unlocked. Player requests
' never carry a stream URL, a playback token or a profile management grant.
sub initPlayers()
    m.syncTimer = m.top.findNode("syncTimer")
    m.syncTimer.observeField("fire","syncPlayer")
    m.commandTimer = m.top.findNode("commandTimer")
    m.commandTimer.observeField("fire","expireReceivedPlay")
    m.resultTimer = m.top.findNode("resultTimer")
    m.resultTimer.observeField("fire","playerResult")
    m.receive = true
    m.published = false
    m.deviceName = left(createObject("roDeviceInfo").getFriendlyName(),48)
    if m.deviceName = "" then m.deviceName = "Roku"
end sub

function playerRequest(route as string, body as object) as object
    task = createObject("roSGNode","Request")
    task.route = "players/"+route
    task.token = m.token
    task.host = m.host
    body.append({profile:m.profile.id,key:m.key})
    task.body = formatJson(body)
    return task
end function

sub startReceiver()
    if m.playersAvailable = false then return
    if m.receive then m.syncTimer.control = "start"
    syncPlayer()
end sub

sub stopReceiver()
    m.syncTimer.control = "stop"
    m.commandTimer.control = "stop"
    if m.syncTask <> invalid
        m.syncTask.unobserveField("reply")
        m.syncTask.control = "STOP"
        m.syncTask = invalid
    end if
    if m.published and m.playersAvailable <> false
        m.unpublish = playerRequest("sync",{receive:false})
        m.unpublish.control = "RUN"
    end if
    m.published = false
    m.incoming = invalid
    m.ack = invalid
    clearRemotes()
end sub

function canReceive() as boolean
    if not m.receive or m.library = invalid or m.room <> invalid or m.trailer or m.music <> invalid then return false
    if m.top.dialog <> invalid and m.top.dialog.isInFocusChain() then return false
    if m.player.visible
        if m.settings.visible or m.active.alternate <> invalid or m.active.extra = true then return false
        return m.active.type = "movie" or m.active.type = "episode"
    end if
    return m.stage = "library" and m.task = invalid and m.closing = ""
end function

sub syncPlayer()
    if m.library = invalid or m.syncTask <> invalid or m.playersAvailable = false then return
    if m.incoming <> invalid
        if m.incoming.action = "play"
            expireReceivedPlay()
        else if m.commandClock.totalMilliseconds() >= 16000
            finishCommand(false)
        end if
        return
    end if
    active = canReceive() or m.ack <> invalid
    if not active and not m.published and m.playersAvailable <> invalid then return
    body = {name:m.deviceName,receive:active}
    if active and m.player.visible and not m.trailer and m.room = invalid
        point = snapshot()
        body.state = {type:point.type,id:point.id,title:m.stream.title,time:point.time,duration:point.duration,paused:m.player.state<>"playing"}
    end if
    if m.ack <> invalid then body.append(m.ack)
    m.published = active
    m.syncTask = playerRequest("sync",body)
    m.syncTask.observeField("reply","playerSynced")
    m.syncClock = createObject("roTimespan")
    m.syncTask.control = "RUN"
end sub

sub playerSynced(event as object)
    if m.syncTask = invalid or not event.getRoSGNode().isSameNode(m.syncTask) then return
    r = event.getData()
    m.syncTask = invalid
    if not r.ok
        if r.status = 404 or r.status = 405 or r.status = 501
            m.playersAvailable = false
            m.syncTimer.control = "stop"
        else if r.status = 401 or r.status = 403
            ' A revoked or re-locked profile must be opened again first.
            m.playersAvailable = invalid
            m.published = false
            m.ack = invalid
            m.syncTimer.control = "stop"
        end if
        return
    end if
    m.playersAvailable = true
    if m.ack <> invalid and r.data.accepted = false then cancelReceivedPlay(m.ack.ack)
    m.ack = invalid
    command = r.data.command
    if command = invalid then return
    m.incoming = command
    m.commandClock = createObject("roTimespan")
    if not canReceive()
        finishCommand(false)
    else if command.action = "play"
        ' Count the sync round trip against the server's deadline and leave
        ' time for the acknowledgement. Older hosts have no remainingMs.
        m.commandLimit = 16000
        if r.data.remainingMs <> invalid
            remaining = r.data.remainingMs - m.syncClock.totalMilliseconds() - 1000
            if remaining < m.commandLimit then m.commandLimit = remaining
        end if
        if m.commandLimit <= 0
            finishCommand(false)
            return
        end if
        m.commandTimer.duration = m.commandLimit / 1000.0
        m.commandTimer.control = "start"
        if m.player.visible then finishVideo("handoff") else playReceivedTitle()
    else if not m.player.visible or command.type <> m.active.type or command.mediaId <> m.active.id
        finishCommand(false)
    else if command.action = "stop"
        finishVideo("return")
        finishCommand(true)
    else if command.action = "seek"
        seekTo(command.position,true)
        checkCommand()
    else if command.action = "pause" or command.action = "resume"
        m.pauseAt = invalid
        m.holdPause = command.action = "pause"
        m.player.control = command.action
        checkCommand()
    else
        finishCommand(false)
    end if
end sub

' The request can outlive the ticket. Drain a late /play via the normal
' cancellation path so its stream is released without opening the decoder.
sub cancelReceivedPlay(id as string)
    if m.active = invalid or m.active.receivedCommand <> id then return
    if m.player.visible
        finishVideo("return")
    else if m.task <> invalid and m.task.route = "play"
        m.cancelled = true
    else if m.closing = "retry" or m.closing = "restart"
        m.closing = "return"
    end if
end sub

sub expireReceivedPlay()
    if m.incoming = invalid or m.incoming.action <> "play" then return
    if m.commandClock.totalMilliseconds() < m.commandLimit then return
    id = m.incoming.id
    finishCommand(false)
    cancelReceivedPlay(id)
end sub

sub playReceivedTitle()
    expireReceivedPlay()
    command = m.incoming
    if command = invalid
        returnToLibrary()
        return
    end if
    playItem({type:command.type,id:command.mediaId,receivedCommand:command.id},command.position)
end sub

' A successful /play reply is not proof the decoder started or sought.
sub checkCommand()
    expireReceivedPlay()
    if m.incoming = invalid or not m.player.visible or m.resumeAt > 0 then return
    command = m.incoming
    playing = m.player.state = "playing"
    paused = m.player.state = "paused"
    if command.action = "play" and playing and m.active.type = command.type and m.active.id = command.mediaId
        finishCommand(true)
    else if command.action = "seek" and (playing or paused) and abs(snapshot().time-command.position) < 1.5
        finishCommand(true)
    else if (command.action = "pause" and paused) or (command.action = "resume" and playing)
        finishCommand(true)
    end if
end sub

sub finishCommand(success as boolean)
    if m.incoming = invalid then return
    m.commandTimer.control = "stop"
    m.ack = {ack:m.incoming.id,failed:not success}
    m.incoming = invalid
    syncPlayer()
end sub
