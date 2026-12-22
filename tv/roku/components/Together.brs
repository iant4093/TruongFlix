' Each TV uses its own authenticated stream and profile. Only the playhead
' and explicit user actions go to the room. Never echo a poll as a new action.
sub initTogether()
    m.roomTimer = m.top.findNode("roomTimer")
    m.roomTimer.observeField("fire","pollRoom")
    m.roomToast = m.top.findNode("roomToast")
    m.toastTimer = m.top.findNode("toastTimer")
    m.toastTimer.observeField("fire","hideRoomToast")
    m.room = invalid
    m.roomJob = invalid
    m.roomChanges = []
    m.roomGuest = false
    m.waitingNext = invalid
end sub

sub hideRoomToast()
    m.roomToast.visible = false
end sub

sub roomNotice(message as string)
    m.toastTimer.control = "stop"
    m.top.findNode("roomText").text = message
    m.roomToast.visible = true
    m.toastTimer.control = "start"
end sub

sub browseRooms(data as object)
    m.rooms = data
    labels = ["Join with a code", "Refresh rooms"]
    for each room in data
        labels.push(room.label + "    ·    " + room.members.count().toStr() + " watching")
    end for
    rows("Watch Together",labels,"rooms")
    m.status.text = "To start a room, open Playback options while watching a title."
end sub

sub joinFromLibrary(code as string)
    request("together/join",{profile:m.profile.id,key:m.key,code:ucase(code.trim())})
end sub

sub roomOptions()
    m.menu = createObject("roSGNode","ContentNode")
    m.actions = []
    m.optionsHeading.text = "Watch Together"
    if m.room = invalid
        addOption("Start a room",{kind:"roomCreate"})
        addOption("Join with a code",{kind:"roomCode"})
        addOption("Browse rooms",{kind:"roomBrowse"})
    else
        m.optionsHeading.text = "Room    " + m.room.code
        addOption("Return to video",{kind:"close"})
        if m.room.waitForAll then state = "On" else state = "Off"
        addOption("Wait for everyone    ·    " + state,{kind:"roomWait"})
        addOption("Leave room",{kind:"roomLeave"})
        for each member in m.room.members
            label = member.name
            if member.you then label += "    ·    You"
            if member.host then label += "    ·    Host"
            if member.buffering then label += "    ·    Buffering"
            addOption(label,{kind:"roomRoster"})
        end for
    end if
    m.options.content = m.menu
    m.options.jumpToItem = 0
    m.options.setFocus(true)
end sub

sub roomOption(action as object)
    if action.kind = "roomLeave"
        leaveRoom()
        closeOptions()
        roomNotice("Left Watch Together")
    else if action.kind = "roomRoster" or action.kind = "room"
        roomOptions()
    else if action.kind = "roomWait"
        if m.room = invalid then return
        reportRoom({action:"wait",on:not m.room.waitForAll})
        closeOptions()
    else if m.roomJob = invalid and m.room = invalid
        if action.kind = "roomCode"
            keyboard("Watch Together code","room")
        else if action.kind = "roomBrowse"
            roomRequest("rooms",invalid)
        else if action.kind = "roomJoin"
            roomRequest("join",{profile:m.profile.id,key:m.key,code:action.code})
        else if action.kind = "roomCreate"
            roomRequest("create",{profile:m.profile.id,key:m.key,type:m.active.type,id:m.active.id,position:snapshot().time,playing:not m.paused,rate:m.mediaRate})
        end if
    end if
end sub

function newRoomTask(route as string, body as dynamic) as object
    task = createObject("roSGNode","Request")
    task.host = m.host
    task.token = m.token
    task.route = "together/" + route
    if body = invalid then task.query = m.query else task.body = formatJson(body)
    return task
end function

sub roomRequest(route as string, body as dynamic)
    task = newRoomTask(route, body)
    m.roomJob = task
    m.roomSent = createObject("roTimespan")
    task.observeField("reply","roomReply")
    task.control = "RUN"
end sub

sub sendLeave(room as object)
    m.roomExit = newRoomTask("leave",{code:room.code,membership:room.membership})
    m.roomExit.control = "RUN"
end sub

sub leaveRoom()
    m.roomTimer.control = "stop"
    hideRoomToast()
    if m.room <> invalid then sendLeave(m.room)
    m.room = invalid
    m.roomChanges = []
    m.roomGuest = false
    m.waitingNext = invalid
    m.roomSettling = invalid
    if m.roomJob <> invalid
        ' An in-flight join must release its own membership when it returns.
        if m.roomJob.route = "together/join" or m.roomJob.route = "together/create"
            m.cancelledJoin = m.roomJob
        else
            m.roomJob.unobserveField("reply")
            m.roomJob.control = "STOP"
        end if
        m.roomJob = invalid
    end if
end sub

sub reportRoom(change as object)
    if m.room = invalid then return
    if change.action = "seek" and m.roomChanges.count() > 0 and m.roomChanges.peek().action = "seek" then m.roomChanges.pop()
    if m.roomChanges.count() >= 12 then m.roomChanges.shift()
    m.roomChanges.push(change)
    pollRoom()
end sub

sub pollRoom()
    if m.room = invalid or m.roomJob <> invalid then return
    if m.waitingNext <> invalid and m.waitingNext.totalMilliseconds() > 20000
        finishVideo("return")
        return
    end if
    body = {profile:m.profile.id,key:m.key,code:m.room.code,membership:m.room.membership,since:m.room.seq}
    if m.roomChanges.count() > 0
        body.append(m.roomChanges.shift())
        roomRequest("report",body)
    else
        body.buffering = not m.player.visible or m.player.state = "buffering" or m.resumeAt > 0
        roomRequest("poll",body)
    end if
end sub

sub roomReply(event as object)
    r = event.getData()
    joined = r.route = "together/join" or r.route = "together/create"
    if m.roomJob = invalid or not event.getRoSGNode().isSameNode(m.roomJob)
        if joined and r.ok then sendLeave(r.data)
        return
    end if
    m.roomJob = invalid
    if not r.ok
        if m.room = invalid
            roomNotice("Couldn’t connect. Check the room code and try again.")
        else if r.status = 404 or r.status = 403 or r.status = 401 or m.roomAlive.totalMilliseconds() > 16000
            leaveRoom()
            if m.player.visible then roomNotice("Watch Together ended")
        end if
        return
    end if
    if r.route = "together/rooms"
        if not m.player.visible or not m.settings.visible then return
        m.menu = createObject("roSGNode","ContentNode")
        m.actions = []
        m.optionsHeading.text = "Join a room"
        for each entry in r.data
            addOption(entry.label,{kind:"roomJoin",code:entry.code})
        end for
        addOption("Join with a code",{kind:"roomCode"})
        m.options.content = m.menu
        m.options.jumpToItem = 0
        m.options.setFocus(true)
        return
    end if
    if joined
        if not m.player.visible or not m.settings.visible
            sendLeave(r.data)
            return
        end if
        startRoom(r.data)
        closeOptions()
        roomNotice("Watching together    ·    Room " + r.data.code)
    else
        if m.room = invalid or r.data.membership <> m.room.membership then return
        m.room = r.data
        m.roomAlive.mark()
        for each member in m.room.members
            if member.you then m.roomGuest = not member.host
        end for
        if m.room.events.count() > 0 and m.player.visible
            last = m.room.events.peek()
            if last.member <> m.roomSelf then roomNotice(last.text)
        end if
        if m.roomChanges.count() > 0
            pollRoom()
            return
        end if
    end if
    syncRoom()
end sub

sub startRoom(data as object)
    m.room = data
    m.roomAlive = createObject("roTimespan")
    m.roomSettling = invalid
    m.roomGuest = false
    m.sleep = invalid
    for each member in data.members
        if member.you
            m.roomGuest = not member.host
            m.roomSelf = member.id
        end if
    end for
    m.roomTimer.control = "start"
end sub

sub playRoomTitle()
    m.waitingNext = invalid
    if m.room = invalid
        showLibrary()
        return
    end if
    nextTitle = {type:m.room.title.type,id:m.room.title.id,label:m.room.label}
    playItem(nextTitle,m.room.position,false,invalid,not m.room.playing or m.room.held)
end sub

sub syncRoom()
    if not m.player.visible or m.closing <> "" or m.room = invalid then return
    if m.active.id <> m.room.title.id or m.active.type <> m.room.title.type
        finishVideo("room")
        return
    end if
    if m.player.state <> "playing" and m.player.state <> "paused" then return
    if m.resumeAt > 0 then return
    running = m.room.playing and not m.room.held
    m.holdPause = not running
    m.paused = not running
    if running and m.player.state = "paused"
        m.pauseAt = invalid
        m.player.control = "resume"
        return
    else if not running and m.player.state = "playing"
        m.player.control = "pause"
        ' Some decoders briefly resume on seek. Wait for the pause to settle
        ' before applying a second correction for drift.
        return
    end if
    if m.roomSettling <> invalid and m.roomSettling.totalMilliseconds() < 1500 then return
    if m.stream.renderedSpeed <> invalid and m.room.rate <> m.mediaRate
        for each rate in [0.5,0.75,1.0,1.25,1.5,1.75,2.0]
            if m.room.rate = rate
                restartAt(m.room.position,{serverSpeed:rate})
                return
            end if
        end for
    end if
    target = m.room.position
    tolerance = 0.6
    if m.room.held then tolerance = 1.5
    if running
        tolerance = 1.5
        target += (m.roomSent.totalMilliseconds()/2000.0)*m.room.rate
    end if
    if abs(snapshot().time - target) > tolerance
        m.roomSettling = createObject("roTimespan")
        seekTo(target,true)
    end if
end sub
